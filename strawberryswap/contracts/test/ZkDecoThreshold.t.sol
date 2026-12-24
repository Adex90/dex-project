// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ZkDecoOracle, IGroth16Verifier5} from "../src/oracle/ZkDecoOracle.sol";
import {ZkPriceFeed} from "../src/oracle/ZkPriceFeed.sol";
import {IChainlinkFeed} from "../src/interfaces/IChainlinkFeed.sol";
import {IZKDecoOracle} from "../src/interfaces/IZKDecoOracle.sol";
import {OracleGroth16Verifier} from "./fixtures/OracleGroth16Verifier.dev.sol";
import {FeedFixtures} from "./fixtures/FeedFixtures.sol";
import {Notaries} from "./utils/Notaries.sol";

/// @notice Mainnet's oracle: a price needs the signatures of two of the provider's three notaries over the same body. Real
///         Groth16 proofs of an ETHUSD body, so the signatures are all that these tests vary.
contract ZkDecoThresholdTest is Test {
    uint256 constant SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    bytes32 constant OTHER_PROVIDER = bytes32(uint256(0x07));

    IGroth16Verifier5 verifier;
    ZkDecoOracle oracle;
    FeedFixtures.Attested f;
    IZKDecoOracle.Attestation a;
    /// The three notaries first and then two outsiders, one of them a notary of another provider.
    uint256[5] keys;

    function setUp() public {
        verifier = IGroth16Verifier5(address(new OracleGroth16Verifier()));
        for (uint256 i; i < 5; ++i) keys[i] = uint256(keccak256(abi.encode("notary", i)));
        // The notaries by address, so that [0] < [1] < [2]
        for (uint256 i; i < 3; ++i) {
            for (uint256 j = i + 1; j < 3; ++j) if (vm.addr(keys[j]) < vm.addr(keys[i])) (keys[i], keys[j]) = (keys[j], keys[i]);
        }
        bytes32[] memory ids = new bytes32[](2);
        (ids[0], ids[1]) = (FeedFixtures.PROVIDER_ID, OTHER_PROVIDER);
        address[][] memory all = new address[][](2);
        // registered in no particular order
        all[0] = Notaries.three(vm.addr(keys[2]), vm.addr(keys[0]), vm.addr(keys[1]))[0];
        all[1] = Notaries.three(vm.addr(keys[4]), vm.addr(keys[0]), vm.addr(keys[1]))[0];
        oracle = new ZkDecoOracle(verifier, 600_000, 2, ids, all);
        f = FeedFixtures.ethusd(0);
        a = IZKDecoOracle.Attestation(FeedFixtures.PROVIDER_ID, FeedFixtures.ETHUSD_QUERY_COMMITMENT, f.price, f.observedAt);
    }

    function _sign(uint256 key, bytes32 body) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, oracle.notaryDigest(FeedFixtures.PROVIDER_ID, body));
        return abi.encodePacked(r, s, v);
    }

    /// The real proof and body, with these signatures.
    function _proof(bytes memory signatures) internal view returns (bytes memory) {
        return abi.encodePacked(f.snark, f.bodyCommitment, signatures);
    }

    function _two(uint256 i, uint256 j) internal view returns (bytes memory) {
        return bytes.concat(_sign(keys[i], f.bodyCommitment), _sign(keys[j], f.bodyCommitment));
    }

    function _accepts(bytes memory signatures) internal view returns (bool) {
        return oracle.verifyAttestation(a, _proof(signatures));
    }

    // ------------------------------------------------------------------ 2 out of 3
    /// Any one key can be lost: the other two are enough.
    function test_anyTwoOfTheThree() public view {
        assertTrue(_accepts(_two(0, 1)));
        assertTrue(_accepts(_two(0, 2)));
        assertTrue(_accepts(_two(1, 2)));
    }

    /// Two different notaries of this provider, in order: nothing else, whoever signs.
    function testFuzz_onlyTwoDifferentNotariesInOrder(uint256 i, uint256 j) public view {
        (i, j) = (bound(i, 0, 4), bound(j, 0, 4));
        assertEq(_accepts(_two(i, j)), i < 3 && j < 3 && i < j);
    }

    /// Whoever steals one key has nothing: not with it twice, not alone, not with a signature of their own.
    function test_oneStolenKeyIsNotEnough() public view {
        bytes memory stolen = _sign(keys[0], f.bodyCommitment);
        assertFalse(_accepts(stolen), "alone");
        assertFalse(_accepts(bytes.concat(stolen, stolen)), "twice");
        assertFalse(_accepts(bytes.concat(stolen, new bytes(65))), "and nothing");
        assertFalse(_accepts(_two(0, 3)), "and an outsider's");
        assertFalse(_accepts(_two(3, 0)), "and an outsider's, first");
    }

    /// The honest notary signed what the provider served. That signature does not vouch for another body.
    function test_theTwoSignTheSameBody() public view {
        bytes32 other = FeedFixtures.ethusd(1).bodyCommitment;
        assertFalse(_accepts(bytes.concat(_sign(keys[0], f.bodyCommitment), _sign(keys[1], other))));
        assertFalse(_accepts(bytes.concat(_sign(keys[0], other), _sign(keys[1], f.bodyCommitment))));
        // and a body that both signed is no use with the proof of another one
        bytes memory both = bytes.concat(_sign(keys[0], other), _sign(keys[1], other));
        assertFalse(oracle.verifyAttestation(a, abi.encodePacked(f.snark, other, both)));
    }

    /// A notary of one provider says nothing about another: [4] is the other provider's, and [2] only this one's.
    function test_eachProviderHasItsOwnNotaries() public view {
        assertFalse(_accepts(_two(1, 4)));
        assertFalse(_accepts(_two(4, 1)));
        assertTrue(oracle.isNotary(OTHER_PROVIDER, vm.addr(keys[4])));
        assertFalse(oracle.isNotary(FeedFixtures.PROVIDER_ID, vm.addr(keys[4])));
        assertFalse(oracle.isNotary(OTHER_PROVIDER, vm.addr(keys[2])));
    }

    // ------------------------------------------------------------------ the format
    function test_exactlyTwoSignatures() public view {
        bytes memory all = bytes.concat(_two(0, 1), _sign(keys[2], f.bodyCommitment));
        assertFalse(_accepts(all), "three");
        assertFalse(_accepts(bytes.concat(_two(0, 1), hex"00")), "a byte more");
        assertFalse(_accepts(""), "none");
        assertEq(_proof(_two(0, 1)).length, 418);
    }

    /// Each signature has one form only, the second as much as the first.
    function test_noOtherFormOfTheSameSignature() public view {
        for (uint256 which; which < 2; ++which) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[which], oracle.notaryDigest(FeedFixtures.PROVIDER_ID, f.bodyCommitment));
            bytes memory high = abi.encodePacked(r, bytes32(SECP_N - uint256(s)), v == 27 ? uint8(28) : uint8(27));
            bytes memory low = abi.encodePacked(r, s, v - 27);
            bytes memory good = _sign(keys[1 - which], f.bodyCommitment);
            assertFalse(_accepts(which == 0 ? bytes.concat(high, good) : bytes.concat(good, high)), "high s");
            assertFalse(_accepts(which == 0 ? bytes.concat(low, good) : bytes.concat(good, low)), "v of 0 or 1");
        }
    }

    // ------------------------------------------------------------------ the registry
    function test_theRegistryIsPublic() public view {
        address[] memory three = oracle.notariesOf(FeedFixtures.PROVIDER_ID);
        assertEq(three.length, 3);
        for (uint256 i; i < 3; ++i) assertTrue(oracle.isNotary(FeedFixtures.PROVIDER_ID, three[i]));
        assertEq(oracle.threshold(), 2);
        assertEq(oracle.notariesOf(bytes32(uint256(1))).length, 0);
    }

    function test_whatTheRegistryRefuses() public {
        (address x, address y, address z) = (address(1), address(2), address(3));
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = FeedFixtures.PROVIDER_ID;
        _refuses(0, ids, Notaries.three(x, y, z)); // nobody has to sign
        _refuses(2, ids, Notaries.only(x)); // fewer than have to sign
        _refuses(2, ids, Notaries.three(x, y, x)); // one twice: it could sign for two
        _refuses(2, ids, Notaries.three(x, y, address(0)));
        _refuses(2, ids, new address[][](0));
        _refuses(2, new bytes32[](0), new address[][](0));
        _refuses(2, new bytes32[](1), Notaries.three(x, y, z)); // provider zero
        bytes32[] memory same = new bytes32[](2);
        (same[0], same[1]) = (ids[0], ids[0]);
        address[][] memory all = new address[][](2);
        (all[0], all[1]) = (Notaries.three(x, y, z)[0], Notaries.three(address(4), address(5), address(6))[0]);
        _refuses(2, same, all); // a provider twice
        new ZkDecoOracle(verifier, 600_000, 2, ids, Notaries.three(x, y, z));
        new ZkDecoOracle(verifier, 600_000, 3, ids, Notaries.three(x, y, z));
    }

    function _refuses(uint256 threshold, bytes32[] memory ids, address[][] memory notaries) internal {
        vm.expectRevert(ZkDecoOracle.BadRegistry.selector);
        new ZkDecoOracle(verifier, 600_000, threshold, ids, notaries);
    }

    // ------------------------------------------------------------------ the feed
    /// The feed does not change: it takes the longer proof, and refuses it with one signature.
    function test_theFeedTakesAPriceThatTwoSigned() public {
        ZkPriceFeed feed = _feed();
        bytes memory one = _proof(_sign(keys[0], f.bodyCommitment));
        vm.expectRevert(ZkPriceFeed.InvalidAttestation.selector);
        feed.submit(a, one);
        feed.submit(a, _proof(_two(0, 2)));
        (uint256 price, uint64 at) = feed.latestVerifiedPrice();
        assertEq(price, f.price);
        assertEq(at, f.observedAt);
    }

    /// Against the figure of ZkPriceFeedIntegration's test_gasOfAPush, with one notary.
    function test_gasOfAPushThatTwoSigned() public {
        ZkPriceFeed feed = _feed();
        bytes memory two = _proof(_two(0, 2));
        uint256 before = gasleft();
        feed.submit(a, two);
        uint256 used = before - gasleft();
        emit log_named_uint("ZkPriceFeed.submit gas with two notaries (first push, cold slot)", used);
        assertLt(used, 400_000);
    }

    function _feed() internal returns (ZkPriceFeed) {
        vm.warp(f.observedAt + 2);
        return new ZkPriceFeed(
            ZkPriceFeed.Config(
                IZKDecoOracle(address(oracle)), FeedFixtures.PROVIDER_ID, FeedFixtures.ETHUSD_QUERY_COMMITMENT, 30, 100e18, 100_000e18,
                IChainlinkFeed(address(0)), 0, 0
            )
        );
    }
}
