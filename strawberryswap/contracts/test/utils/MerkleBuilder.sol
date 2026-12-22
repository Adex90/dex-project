// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice TEST ONLY: builds FairLaunch allocation trees the way frontend/src/lib/fairlaunch.ts does, so the tests can
///         make allocations of any shape. Leaves in index order; each level hashes neighbours pairwise in sorted order;
///         an odd last node moves up a level unchanged (no duplication), so its proof simply has no sibling there.
library MerkleBuilder {
    function leaf(uint256 index, address account, uint256 amount) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))));
    }

    function hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    function leaves(address[] memory accounts, uint256[] memory amounts) internal pure returns (bytes32[] memory out) {
        require(accounts.length == amounts.length && accounts.length > 0, "MerkleBuilder: shape");
        out = new bytes32[](accounts.length);
        for (uint256 i; i < accounts.length; ++i) out[i] = leaf(i, accounts[i], amounts[i]);
    }

    function root(bytes32[] memory level) internal pure returns (bytes32) {
        require(level.length > 0, "MerkleBuilder: empty");
        while (level.length > 1) level = up(level);
        return level[0];
    }

    function proof(bytes32[] memory level, uint256 index) internal pure returns (bytes32[] memory p) {
        require(index < level.length, "MerkleBuilder: index");
        bytes32[] memory tmp = new bytes32[](256);
        uint256 n;
        while (level.length > 1) {
            uint256 sibling = index ^ 1;
            if (sibling < level.length) tmp[n++] = level[sibling];
            level = up(level);
            index >>= 1;
        }
        p = new bytes32[](n);
        for (uint256 i; i < n; ++i) p[i] = tmp[i];
    }

    function up(bytes32[] memory level) internal pure returns (bytes32[] memory next) {
        uint256 n = level.length;
        next = new bytes32[]((n + 1) / 2);
        for (uint256 i; i < n / 2; ++i) next[i] = hashPair(level[2 * i], level[2 * i + 1]);
        if (n % 2 == 1) next[n / 2] = level[n - 1];
    }
}
