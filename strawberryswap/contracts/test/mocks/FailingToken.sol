// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Min} from "../../src/interfaces/IERC20Min.sol";
import {Math} from "../../src/utils/Math.sol";

/// @dev A plain token until something happens to it. `destroy` is what Sky's governance can do with DAI on Arbitrum One: take
///      anybody's, without asking. `freeze` is what Circle and Tether can do. The rest is what a bad upgrade can.
contract FailingToken is IERC20Min {
    enum Way {
        Works,
        Paused, // no transfer goes through
        AnswersFalse, // transfers move nothing and say so
        Reverts, // `balanceOf` too
        Empty, // no code behind the proxy: every call succeeds and says nothing
        BurnsGas, // every call takes all the gas it gets
        Floods // every call answers more than its caller can pay to copy
    }

    uint8 public constant decimals = 18;
    Way public way;
    mapping(address => bool) public frozen;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => uint256) private _balance;

    // ---------------------------------------------------------------- what its issuer can do
    function mint(address to, uint256 a) external {
        _balance[to] += a;
    }

    function destroy(address of_, uint256 a) external {
        _balance[of_] -= a;
    }

    function freeze(address who, bool yes) external {
        frozen[who] = yes;
    }

    function fail(Way w) external {
        way = w;
    }

    // ---------------------------------------------------------------- ERC-20
    function balanceOf(address who) external view returns (uint256) {
        _misbehave();
        return _balance[who];
    }

    function approve(address s, uint256 a) external returns (bool) {
        allowance[msg.sender][s] = a;
        return true;
    }

    function transfer(address to, uint256 a) external returns (bool) {
        return _move(msg.sender, to, a);
    }

    function transferFrom(address from, address to, uint256 a) external returns (bool) {
        if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= a;
        return _move(from, to, a);
    }

    function _move(address from, address to, uint256 a) private returns (bool) {
        _misbehave();
        require(way != Way.Paused && !frozen[from] && !frozen[to], "no transfer");
        if (way == Way.AnswersFalse) return false;
        _balance[from] -= a;
        _balance[to] += a;
        return true;
    }

    function _misbehave() private view {
        if (way < Way.Reverts) return;
        require(way != Way.Reverts, "broken");
        bool burn = way == Way.BurnsGas;
        uint256 size = way == Way.Floods ? Math.sqrt(gasleft() * 300) * 32 : 0; // 0.6 of the gas, and as much to copy it
        assembly {
            if burn { invalid() }
            return(0, size)
        }
    }
}
