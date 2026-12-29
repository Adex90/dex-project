// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IZKDecoOracle} from "../interfaces/IZKDecoOracle.sol";

/// @dev ABI of a snarkjs-generated Groth16 verifier for `circuits/zkdeco_oracle` (5 public inputs).
interface IGroth16Verifier5 {
    function verifyProof(uint256[2] calldata a, uint256[2][2] calldata b, uint256[2] calldata c, uint256[5] calldata pub)
        external
        view
        returns (bool);
}

/// @title ZkDecoOracle
/// @notice On-chain verifier for zk-DECO price attestations; implements `IZKDecoOracle` for `SyntheticRWA`.
///
/// WHAT `verifyAttestation` CHECKS (both must hold)
///   1. SNARK: a Groth16 proof of `circuits/zkdeco_oracle` for the public inputs
///        [providerId, queryCommitment, price, observedAt, bodyCommitment]
///      i.e. "a body committed to by `bodyCommitment` contains the hidden query behind `queryCommitment`
///      and that price/timestamp".
///   2. NOTARIES: `threshold` different notaries registered for `providerId` signed the same (providerId,
///      bodyCommitment), i.e. each of them fetched that very body from that provider over TLS.
///
/// ⚠ TRUST MODEL (honest statement). Until in-circuit TLS verification exists (see the circuit header), the
///   authenticity of the TLS session rests on the notaries registered for each provider. Whoever holds `threshold` of
///   their keys can attest arbitrary bodies for THAT provider and nothing else; whoever holds fewer can do nothing.
///   Mainnet takes 2 out of 3 (DeployMainnet), so one key can be stolen or lost without consequence. The registry is
///   IMMUTABLE (set in the constructor; no admin can swap a notary): with fewer than `threshold` keys left, that
///   provider's prices end, and what depends on them needs a new deployment. The testnet has one notary, its operator's.
///
///   They sign the same BODY, not prices that are close, so a stolen key gives no room to shade the price either. What
///   this asks of the provider is to serve all of them the same body during the second in which they fetch it.
///
/// Proof wire format (288 + 65·threshold bytes: 353 with one notary, 418 with two):
///   abi.encode(uint256[2] a, uint256[2][2] b, uint256[2] c)  [256 B]  ++  bodyCommitment [32 B]
///   ++ the signatures, ordered by their signers' addresses, ascending:  r [32 B] ++ s [32 B] ++ v [1 B]
contract ZkDecoOracle is IZKDecoOracle {
    IGroth16Verifier5 public immutable verifier;
    /// @dev Gas forwarded to the SNARK verifier. Bounds the burn caused by malformed proofs (a failed EC
    ///      precompile consumes all forwarded gas). See JoinSplitVerifierAdapter for the rationale.
    uint256 public immutable verifierGas;
    /// @notice How many different notaries of the provider have to sign the same body.
    uint256 public immutable threshold;
    mapping(bytes32 => mapping(address => bool)) public isNotary; // providerId => signer (immutable after construction)
    mapping(bytes32 => address[]) private _notaries;

    /// @dev secp256k1 group order / 2: reject malleable (high-s) signatures.
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;
    bytes32 private constant DOMAIN = keccak256("StrawberrySwap.zkdeco.notary.v1");

    error BadRegistry();

    /// @param notaries for each provider, all its notaries: at least `threshold_`, none twice
    constructor(
        IGroth16Verifier5 verifier_,
        uint256 verifierGas_,
        uint256 threshold_,
        bytes32[] memory providerIds,
        address[][] memory notaries
    ) {
        if (
            address(verifier_) == address(0) || verifierGas_ < 300_000 || threshold_ == 0 || providerIds.length == 0
                || providerIds.length != notaries.length
        ) {
            revert BadRegistry();
        }
        verifier = verifier_;
        verifierGas = verifierGas_;
        threshold = threshold_;
        for (uint256 i; i < providerIds.length; ++i) {
            bytes32 id = providerIds[i];
            if (id == bytes32(0) || notaries[i].length < threshold_ || _notaries[id].length != 0) revert BadRegistry();
            for (uint256 j; j < notaries[i].length; ++j) {
                address notary = notaries[i][j];
                if (notary == address(0) || isNotary[id][notary]) revert BadRegistry();
                isNotary[id][notary] = true;
            }
            _notaries[id] = notaries[i];
        }
    }

    /// @notice All the notaries of a provider, none if it is unknown. Whoever verifies a deployment should read them here.
    function notariesOf(bytes32 providerId) external view returns (address[] memory) {
        return _notaries[providerId];
    }

    /// @notice The digest each notary signs for a given body commitment (EIP-191 personal-sign over it).
    function notaryDigest(bytes32 providerId, bytes32 bodyCommitment) public pure returns (bytes32) {
        bytes32 inner = keccak256(abi.encode(DOMAIN, providerId, bodyCommitment));
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", inner));
    }

    function verifyAttestation(Attestation calldata a, bytes calldata proof) external view returns (bool ok) {
        if (proof.length != 288 + 65 * threshold) return false;
        bytes32 bodyCommitment = bytes32(proof[256:288]);
        // ---- 2. the notaries' signatures over (providerId, bodyCommitment)
        if (!_signed(a.providerId, bodyCommitment, proof[288:])) return false;

        // ---- 1. SNARK
        (uint256[2] memory pa, uint256[2][2] memory pb, uint256[2] memory pc) =
            abi.decode(proof[0:256], (uint256[2], uint256[2][2], uint256[2]));
        uint256[5] memory pub = [uint256(a.providerId), uint256(a.queryCommitment), a.price, uint256(a.observedAt), uint256(bodyCommitment)];
        try verifier.verifyProof{gas: verifierGas}(pa, pb, pc, pub) returns (bool res) {
            return res;
        } catch {
            return false;
        }
    }

    /// @dev Whether every one of the signatures (65 bytes each) is by another notary of the provider. Ascending addresses
    ///      cannot repeat. An unknown provider has no notaries.
    function _signed(bytes32 providerId, bytes32 bodyCommitment, bytes calldata signatures) private view returns (bool) {
        bytes32 digest = notaryDigest(providerId, bodyCommitment);
        address last;
        for (uint256 at; at < signatures.length; at += 65) {
            bytes32 r = bytes32(signatures[at:at + 32]);
            bytes32 s = bytes32(signatures[at + 32:at + 64]);
            uint8 v = uint8(signatures[at + 64]);
            if ((v != 27 && v != 28) || uint256(s) > HALF_N) return false;
            address signer = ecrecover(digest, v, r, s); // zero if it is no signature
            if (signer <= last || !isNotary[providerId][signer]) return false;
            last = signer;
        }
        return true;
    }
}
