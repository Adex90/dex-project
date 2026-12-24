// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";

/// @title CeremonyVerifiers
/// @notice Loads the Groth16 verifiers of the public trusted setup for the deployment scripts, and refuses any other. That a
///         file is in src/verifiers proves nothing: two that were there had been made on a phase 1 of unknown origin, and
///         whoever ran it could forge proofs. Two things count.
///
///         THE RECORD, src/verifiers/ceremony.json. circuits/scripts/ceremony-check.mjs writes it (`record`) once it has
///         checked the whole ceremony: every contribution, the beacon, and that the proving keys in use are the same ones. It
///         names each verifier's source by its hash. It is a file like any other, so whoever deploys runs that check too
///         (docs/CEREMONY_C0_RUNBOOK.md, section 7).
///
///         THE KEY ITSELF, whatever a record may say:
///          * its alpha and beta are the public phase 1's: they stay in every key made from it;
///          * somebody contributed to phase 2: in a key without contributions delta is the generator of the curve, and anyone
///            can forge proofs for it;
///          * the code about to be deployed holds the key of the source that was checked.
abstract contract CeremonyVerifiers is Script {
    string internal constant DIRECTORY = "src/verifiers/";
    string internal constant RECORD = "src/verifiers/ceremony.json";
    string internal constant RECORD_FORMAT = "strawberryswap.ceremony.v1";

    // The checker's own values (circuits/scripts/ceremony.lib.mjs); circuits/test/ceremony.test.mjs compares the two files.
    uint256 internal constant MIN_CONTRIBUTORS = 10;
    // The public phase 1: powersOfTau28_hez_final_16.ptau or _17.ptau.
    string internal constant PHASE1_16 =
        "6a6277a2f74e1073601b4f9fed6e1e55226917efb0f0db8a07d98ab01df1ccf43eb0e8c3159432acd4960e2f29fe84a4198501fa54c8dad9e43297453efec125";
    string internal constant PHASE1_17 =
        "6247a3433948b35fbfae414fa5a9355bfb45f56efa7ab4929e669264a0258976741dfbe3288bfb49828e5df02c2e633df38d2245e30162ae7e3bcca5b8b49345";
    uint256 internal constant ALPHA_X = 20491192805390485299153009773594534940189261866228447918068658471970481763042;
    uint256 internal constant ALPHA_Y = 9383485363053290200918347156157836566562967994039712273449902621266178545958;
    uint256 internal constant BETA_X1 = 4252822878758300859123897981450591353533073413197771768651442665752259397132;
    uint256 internal constant BETA_X2 = 6375614351688725206403948262868962793625744043794305715222011528459656738731;
    uint256 internal constant BETA_Y1 = 21847035105528745403288232691147584728191162732299865338377159692350059136679;
    uint256 internal constant BETA_Y2 = 10505242626370262277552901082094356697409835680220590971873171140371331206856;
    // The generator of G2, in the order of the pairing precompile.
    uint256 internal constant G2_X1 = 11559732032986387107991004021392285783925812861821192530917403151452391805634;
    uint256 internal constant G2_X2 = 10857046999023057135944570762232829481370756359578518086990519993285655852781;
    uint256 internal constant G2_Y1 = 4082367875863433681332203403145435568316851327593401208105741076214120093531;
    uint256 internal constant G2_Y2 = 8495653923123431417604973247489272438418190587263600148770280649306958101930;

    /// @notice The creation code of the ceremony's `name`. Reverts, with the reason, unless everything above holds.
    function ceremonyVerifier(string memory name) internal returns (bytes memory code) {
        string memory path = string.concat(DIRECTORY, name, ".sol");
        require(vm.exists(RECORD), string.concat(name, ": there is no record of a ceremony (docs/CEREMONY_C0_RUNBOOK.md)"));
        require(vm.exists(path), string.concat(name, ": the ceremony's verifier is not in src/verifiers"));
        code = vm.getCode(string.concat(path, ":", name));
        checkProvenance(name, vm.readFile(path), code, vm.readFile(RECORD));
    }

    function checkProvenance(string memory name, string memory source, bytes memory code, string memory record) internal view {
        // ---- what was checked and recorded
        require(_same(vm.parseJsonString(record, ".format"), RECORD_FORMAT), "the record is not a ceremony's");
        string memory phase1 = vm.parseJsonString(record, ".phase1Blake2b");
        require(_same(phase1, PHASE1_16) || _same(phase1, PHASE1_17), "the record is not of the public phase 1");
        string memory entry = string.concat(".verifiers.", name);
        require(vm.keyExistsJson(record, entry), string.concat(name, ": the record does not name it"));
        require(
            vm.parseJsonUint(record, string.concat(entry, ".contributions")) >= MIN_CONTRIBUTORS,
            string.concat(name, ": too few people contributed")
        );
        require(
            bytes(vm.parseJsonString(record, string.concat(entry, ".beacon"))).length >= 64
                && bytes(vm.parseJsonString(record, string.concat(entry, ".beaconSource"))).length != 0,
            string.concat(name, ": no beacon closed its ceremony")
        );
        require(
            sha256(bytes(source)) == vm.parseJsonBytes32(record, string.concat(entry, ".sourceSha256")),
            string.concat(name, ": its source is not the one that was checked")
        );

        // ---- what the key shows
        uint256[4] memory delta = _point(source, "delta");
        uint256[4] memory beta = _point(source, "beta");
        uint256[4] memory gamma = _point(source, "gamma");
        (uint256 alphaX, uint256 alphaY) = (_constant(source, "alphax"), _constant(source, "alphay"));
        require(
            alphaX == ALPHA_X && alphaY == ALPHA_Y && _equal(beta, [BETA_X1, BETA_X2, BETA_Y1, BETA_Y2]),
            string.concat(name, ": its key was not made from the public phase 1")
        );
        uint256[4] memory generator = [G2_X1, G2_X2, G2_Y1, G2_Y2];
        require(
            _equal(gamma, generator) && !_equal(delta, generator),
            string.concat(name, ": nobody contributed to its key, so anyone can forge proofs for it")
        );
        bool held = _holds(code, alphaX) && _holds(code, alphaY);
        for (uint256 i; i < 4; ++i) held = held && _holds(code, beta[i]) && _holds(code, delta[i]);
        require(held, string.concat(name, ": the compiled code does not hold that key"));
    }

    /// @dev One of the G2 points of a snarkjs verifier, in the order of the pairing precompile.
    function _point(string memory source, string memory name) private pure returns (uint256[4] memory) {
        return [
            _constant(source, string.concat(name, "x1")),
            _constant(source, string.concat(name, "x2")),
            _constant(source, string.concat(name, "y1")),
            _constant(source, string.concat(name, "y2"))
        ];
    }

    /// @dev `uint256 constant <name> = <decimal>;` in a snarkjs verifier.
    function _constant(string memory source, string memory name) internal pure returns (uint256) {
        string[] memory at = vm.split(source, string.concat("uint256 constant ", name));
        require(at.length == 2, string.concat("not a snarkjs verifier: no single ", name));
        return vm.parseUint(vm.trim(vm.split(vm.split(at[1], ";")[0], "=")[1]));
    }

    /// @dev Whether `code` has `word` in it, without its leading zeros, as the compiler pushes it.
    function _holds(bytes memory code, uint256 word) private pure returns (bool) {
        uint256 length;
        for (uint256 w = word; w != 0; w >>= 8) ++length;
        uint256 mask = type(uint256).max >> (256 - 8 * length);
        for (uint256 end = length; end <= code.length; ++end) {
            uint256 window; // the 32 bytes that end there
            assembly ("memory-safe") {
                window := mload(add(code, end))
            }
            if (window & mask == word) return true;
        }
        return false;
    }

    function _equal(uint256[4] memory a, uint256[4] memory b) private pure returns (bool) {
        return a[0] == b[0] && a[1] == b[1] && a[2] == b[2] && a[3] == b[3];
    }

    function _same(string memory a, string memory b) private pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
