// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice The notaries of one provider, as `ZkDecoOracle`'s constructor takes them.
library Notaries {
    function only(address a) internal pure returns (address[][] memory all) {
        all = new address[][](1);
        all[0] = new address[](1);
        all[0][0] = a;
    }

    function three(address a, address b, address c) internal pure returns (address[][] memory all) {
        all = new address[][](1);
        all[0] = new address[](3);
        (all[0][0], all[0][1], all[0][2]) = (a, b, c);
    }
}
