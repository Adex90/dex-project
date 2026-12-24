// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {DeployVerifiers} from "../../script/DeployVerifiers.s.sol";

contract Gate is DeployVerifiers {
    string[10] public names =
        ["alphax", "alphay", "betax1", "betax2", "betay1", "betay2", "deltax1", "deltax2", "deltay1", "deltay2"];

    function load(string memory name) external returns (bytes memory) {
        return ceremonyVerifier(name);
    }

    function check(string memory source, bytes memory code, string memory record) external view {
        checkProvenance("JoinSplitGroth16Verifier", source, code, record);
    }

    /// The key of a source as the compiler lays it out, each number without its leading zeros: enough for the gate.
    function codeOf(string memory source) external view returns (bytes memory code) {
        for (uint256 i; i < 10; ++i) {
            uint256 value = _constant(source, names[i]);
            uint8 n = 32;
            while (n > 1 && value >> (8 * (n - 1)) == 0) --n;
            code = bytes.concat(code, bytes1(0x5f + n)); // PUSHn
            for (; n > 0; --n) code = bytes.concat(code, bytes1(uint8(value >> (8 * (n - 1)))));
        }
    }
}

/// @notice script/DeployVerifiers.s.sol deploys the verifiers of a checked ceremony, and no others.
contract DeployVerifiersTest is Test {
    string constant PUBLIC_PHASE1 =
        "6a6277a2f74e1073601b4f9fed6e1e55226917efb0f0db8a07d98ab01df1ccf43eb0e8c3159432acd4960e2f29fe84a4198501fa54c8dad9e43297453efec125";
    string constant PUBLIC_PHASE1_17 =
        "6247a3433948b35fbfae414fa5a9355bfb45f56efa7ab4929e669264a0258976741dfbe3288bfb49828e5df02c2e633df38d2245e30162ae7e3bcca5b8b49345";
    string constant BEACON = "4a8f1c0e5b7d29e36f8a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60";
    Gate gate;
    string dev; // a verifier with development keys: the testnet's
    string good; // the same with the public phase 1's alpha and beta, as the ceremony's will have

    function setUp() public {
        gate = new Gate();
        dev = vm.readFile("test/fixtures/JoinSplitGroth16Verifier.dev.sol");
        good = _phase1(
            dev,
            [
                20491192805390485299153009773594534940189261866228447918068658471970481763042,
                9383485363053290200918347156157836566562967994039712273449902621266178545958,
                4252822878758300859123897981450591353533073413197771768651442665752259397132,
                6375614351688725206403948262868962793625744043794305715222011528459656738731,
                21847035105528745403288232691147584728191162732299865338377159692350059136679,
                10505242626370262277552901082094356697409835680220590971873171140371331206856
            ]
        );
    }

    function test_aCheckedVerifierPasses() public view {
        gate.check(good, gate.codeOf(good), _record(good));
        gate.check(good, gate.codeOf(good), _record(good, PUBLIC_PHASE1_17, 12, BEACON, "drand")); // the larger file
        string memory short = _with(_with(good, "deltax1", 7 << 200), "deltay2", 9); // numbers with leading zeros
        gate.check(short, gate.codeOf(short), _record(short));
    }

    /// While there is no ceremony the script stops before it asks for a key; every generated verifier in src/verifiers, now or
    /// later, has to be the ceremony's.
    function test_whatTheRepositoryHolds() public {
        if (!vm.exists("src/verifiers/ceremony.json")) {
            vm.expectRevert(bytes("JoinSplitGroth16Verifier: there is no record of a ceremony (docs/CEREMONY_C0_RUNBOOK.md)"));
            gate.run();
        }
        VmSafe.DirEntry[] memory files = vm.readDir("src/verifiers");
        for (uint256 i; i < files.length; ++i) {
            string[] memory path = vm.split(files[i].path, "/");
            string[] memory name = vm.split(path[path.length - 1], "Groth16Verifier.sol");
            if (name.length == 2) gate.load(string.concat(name[0], "Groth16Verifier"));
        }
    }

    /// The two that came in with #52 were made from this phase 1. A record that vouched for them would not help.
    function test_notTheOnesThatWereRemoved() public {
        string memory theirs = _phase1(
            dev,
            [
                11131762988392695870758836975206762070359610589069659730294999741892552337336,
                4540602947427580242695419367643921428491258916808934987858553926106636552246,
                9514932135781523695100448090567787604941330065629923433627164858823729730342,
                19861177317594706726213230032920070462847074716568667853184715872093243588738,
                7328468561751120991942937455755437918859731554070233060202698120994767827342,
                20659856159971204981053356499238672222043152951047664270179226035733549019936
            ]
        );
        _refused(theirs, _record(theirs), ": its key was not made from the public phase 1");
    }

    function test_notTheDevelopmentKeys() public {
        _refused(dev, _record(dev), ": its key was not made from the public phase 1");
        for (uint256 i; i < 6; ++i) { // every coordinate of alpha and beta counts
            string memory almost = _with(good, gate.names(i), 1);
            _refused(almost, _record(almost), ": its key was not made from the public phase 1");
        }
    }

    function test_notAKeyThatNobodyContributedTo() public {
        string memory open = _with(good, "deltax1", 11559732032986387107991004021392285783925812861821192530917403151452391805634);
        open = _with(open, "deltax2", 10857046999023057135944570762232829481370756359578518086990519993285655852781);
        open = _with(open, "deltay1", 4082367875863433681332203403145435568316851327593401208105741076214120093531);
        open = _with(open, "deltay2", 8495653923123431417604973247489272438418190587263600148770280649306958101930);
        _refused(open, _record(open), ": nobody contributed to its key, so anyone can forge proofs for it");
        string[4] memory gamma = ["gammax1", "gammax2", "gammay1", "gammay2"];
        for (uint256 i; i < 4; ++i) {
            string memory odd = _with(good, gamma[i], 7);
            _refused(odd, _record(odd), ": nobody contributed to its key, so anyone can forge proofs for it");
        }
    }

    function test_notASourceChangedAfterTheCheck() public {
        _refused(string.concat(good, " "), _record(good), ": its source is not the one that was checked");
    }

    function test_notWithoutWhatARealCeremonyHas() public {
        _refused(good, _record(good, PUBLIC_PHASE1, 9, BEACON, "drand"), ": too few people contributed");
        _refused(good, _record(good, PUBLIC_PHASE1, 10, "", "drand"), ": no beacon closed its ceremony");
        _refused(good, _record(good, PUBLIC_PHASE1, 10, BEACON, ""), ": no beacon closed its ceremony");
    }

    function test_notARecordOfAnotherPhase1() public {
        bytes memory code = gate.codeOf(good);
        string memory record = _record(good, vm.replace(PUBLIC_PHASE1, "6a62", "6a63"), 10, BEACON, "drand");
        vm.expectRevert(bytes("the record is not of the public phase 1"));
        gate.check(good, code, record);
        record = vm.replace(_record(good), "strawberryswap.ceremony.v1", "something else");
        vm.expectRevert(bytes("the record is not a ceremony's"));
        gate.check(good, code, record);
    }

    function test_notAVerifierThatTheRecordDoesNotName() public {
        _refused(good, vm.replace(_record(good), "JoinSplitGroth16Verifier", "Another"), ": the record does not name it");
    }

    function test_notOtherCodeThanTheSources() public {
        string memory record = _record(good);
        for (uint256 i; i < 10; ++i) { // the code of the same verifier with one number of its key changed
            bytes memory code = gate.codeOf(_with(good, gate.names(i), 1));
            vm.expectRevert(bytes("JoinSplitGroth16Verifier: the compiled code does not hold that key"));
            gate.check(good, code, record);
        }
    }

    // ------------------------------------------------------------------ helpers
    function _refused(string memory source, string memory record, string memory why) internal {
        bytes memory code = gate.codeOf(source);
        vm.expectRevert(bytes(string.concat("JoinSplitGroth16Verifier", why)));
        gate.check(source, code, record);
    }

    function _phase1(string memory source, uint256[6] memory v) internal pure returns (string memory) {
        source = _with(_with(source, "alphax", v[0]), "alphay", v[1]);
        return _with(_with(_with(_with(source, "betax1", v[2]), "betax2", v[3]), "betay1", v[4]), "betay2", v[5]);
    }

    function _with(string memory source, string memory name, uint256 value) internal pure returns (string memory) {
        string memory declared = string.concat("uint256 constant ", name);
        string memory was = vm.split(vm.split(source, declared)[1], ";")[0];
        return vm.replace(source, string.concat(declared, was, ";"), string.concat(declared, " = ", vm.toString(value), ";"));
    }

    function _record(string memory source) internal pure returns (string memory) {
        return _record(source, PUBLIC_PHASE1, 10, BEACON, "drand mainnet, round 5000000");
    }

    function _record(string memory source, string memory phase1, uint256 contributions, string memory beacon, string memory from)
        internal
        pure
        returns (string memory)
    {
        return string.concat(
            '{"format":"strawberryswap.ceremony.v1","phase1Blake2b":"', phase1,
            '","verifiers":{"JoinSplitGroth16Verifier":{"contributions":', vm.toString(contributions),
            ',"beacon":"', beacon, '","beaconSource":"', from,
            '","sourceSha256":"', vm.toString(sha256(bytes(source))), '"}}}'
        );
    }
}
