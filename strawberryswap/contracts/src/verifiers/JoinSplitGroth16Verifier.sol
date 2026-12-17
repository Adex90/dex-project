// SPDX-License-Identifier: GPL-3.0
/*
    Copyright 2021 0KIMS association.

    This file is generated with [snarkJS](https://github.com/iden3/snarkjs).

    snarkJS is a free software: you can redistribute it and/or modify it
    under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    snarkJS is distributed in the hope that it will be useful, but WITHOUT
    ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
    or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public
    License for more details.

    You should have received a copy of the GNU General Public License
    along with snarkJS. If not, see <https://www.gnu.org/licenses/>.
*/

pragma solidity >=0.7.0 <0.9.0;

contract JoinSplitGroth16Verifier {
    // Scalar field size
    uint256 constant r    = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    // Base field size
    uint256 constant q   = 21888242871839275222246405745257275088696311157297823662689037894645226208583;

    // Verification Key data
    uint256 constant alphax  = 11131762988392695870758836975206762070359610589069659730294999741892552337336;
    uint256 constant alphay  = 4540602947427580242695419367643921428491258916808934987858553926106636552246;
    uint256 constant betax1  = 9514932135781523695100448090567787604941330065629923433627164858823729730342;
    uint256 constant betax2  = 19861177317594706726213230032920070462847074716568667853184715872093243588738;
    uint256 constant betay1  = 7328468561751120991942937455755437918859731554070233060202698120994767827342;
    uint256 constant betay2  = 20659856159971204981053356499238672222043152951047664270179226035733549019936;
    uint256 constant gammax1 = 11559732032986387107991004021392285783925812861821192530917403151452391805634;
    uint256 constant gammax2 = 10857046999023057135944570762232829481370756359578518086990519993285655852781;
    uint256 constant gammay1 = 4082367875863433681332203403145435568316851327593401208105741076214120093531;
    uint256 constant gammay2 = 8495653923123431417604973247489272438418190587263600148770280649306958101930;
    uint256 constant deltax1 = 16449805917216705115859207074527183710933922120636585115786105509285300525145;
    uint256 constant deltax2 = 19715371560310160062852203238571400117041617321488538050483950599997530647636;
    uint256 constant deltay1 = 9882214338180080194792998152765045730426227143845087808923976666652939902229;
    uint256 constant deltay2 = 4666554976197799479859017556399251561485105182375088013040728329998980433807;

    
    uint256 constant IC0x = 18242964288199096628316831557187374784755313609103376837948304237054371390194;
    uint256 constant IC0y = 17595812254463608785120399163805391695689312610483479670793606723383327711978;
    
    uint256 constant IC1x = 8113326507303180652432104667875962112061774536872711981497655183755246186668;
    uint256 constant IC1y = 15753558689360888656481099506076125625579026084075739948302804012905299192957;
    
    uint256 constant IC2x = 16432323496565558955451420528237451253878148397772709436379329152265801597729;
    uint256 constant IC2y = 1735029160135059969297445507682030157512341820022158988792134009170504121283;
    
    uint256 constant IC3x = 25973907171294548483833938065258576250078737034327597526660622833921950435;
    uint256 constant IC3y = 10177154869331953422039177305674636389922863779402900448397160738748379908451;
    
    uint256 constant IC4x = 21741874700759515951681042226293538751453270010741383825220728330647394726389;
    uint256 constant IC4y = 15854374645358954509912698872594699873313229790579421980662170851427331107217;
    
    uint256 constant IC5x = 5311744156997546571134776928893773899655071504658229421349489118808247427729;
    uint256 constant IC5y = 13024503995017494149689568679170337583066885669680258255125465329012035662018;
    
    uint256 constant IC6x = 2542592510383505667286302149399090441074975471155162862902868274122807557253;
    uint256 constant IC6y = 1659800211467656190549747475786981295296355777846134863341218119751618060147;
    
    uint256 constant IC7x = 6431198959685667999475569366198076034850762625947464372321937247705637110385;
    uint256 constant IC7y = 4503119695174141737143372158677689367741929936009085323714476515472132792009;
    
    uint256 constant IC8x = 6895045872375331529063882169799334344292692111064412261395368810451961498929;
    uint256 constant IC8y = 20455502700226506627310932644435125707099861360658670952934056347440160629099;
    
    uint256 constant IC9x = 15192689785716336407338079005473386490777310695026494597856718654411537545289;
    uint256 constant IC9y = 774259345543433828508195146276452165364565807445167597865112550177595009684;
    
 
    // Memory data
    uint16 constant pVk = 0;
    uint16 constant pPairing = 128;

    uint16 constant pLastMem = 896;

    function verifyProof(uint[2] calldata _pA, uint[2][2] calldata _pB, uint[2] calldata _pC, uint[9] calldata _pubSignals) public view returns (bool) {
        assembly {
            function checkField(v) {
                if iszero(lt(v, r)) {
                    mstore(0, 0)
                    return(0, 0x20)
                }
            }
            
            // G1 function to multiply a G1 value(x,y) to value in an address
            function g1_mulAccC(pR, x, y, s) {
                let success
                let mIn := mload(0x40)
                mstore(mIn, x)
                mstore(add(mIn, 32), y)
                mstore(add(mIn, 64), s)

                success := staticcall(sub(gas(), 2000), 7, mIn, 96, mIn, 64)

                if iszero(success) {
                    mstore(0, 0)
                    return(0, 0x20)
                }

                mstore(add(mIn, 64), mload(pR))
                mstore(add(mIn, 96), mload(add(pR, 32)))

                success := staticcall(sub(gas(), 2000), 6, mIn, 128, pR, 64)

                if iszero(success) {
                    mstore(0, 0)
                    return(0, 0x20)
                }
            }

            function checkPairing(pA, pB, pC, pubSignals, pMem) -> isOk {
                let _pPairing := add(pMem, pPairing)
                let _pVk := add(pMem, pVk)

                mstore(_pVk, IC0x)
                mstore(add(_pVk, 32), IC0y)

                // Compute the linear combination vk_x
                
                g1_mulAccC(_pVk, IC1x, IC1y, calldataload(add(pubSignals, 0)))
                
                g1_mulAccC(_pVk, IC2x, IC2y, calldataload(add(pubSignals, 32)))
                
                g1_mulAccC(_pVk, IC3x, IC3y, calldataload(add(pubSignals, 64)))
                
                g1_mulAccC(_pVk, IC4x, IC4y, calldataload(add(pubSignals, 96)))
                
                g1_mulAccC(_pVk, IC5x, IC5y, calldataload(add(pubSignals, 128)))
                
                g1_mulAccC(_pVk, IC6x, IC6y, calldataload(add(pubSignals, 160)))
                
                g1_mulAccC(_pVk, IC7x, IC7y, calldataload(add(pubSignals, 192)))
                
                g1_mulAccC(_pVk, IC8x, IC8y, calldataload(add(pubSignals, 224)))
                
                g1_mulAccC(_pVk, IC9x, IC9y, calldataload(add(pubSignals, 256)))
                

                // -A
                mstore(_pPairing, calldataload(pA))
                mstore(add(_pPairing, 32), mod(sub(q, calldataload(add(pA, 32))), q))

                // B
                mstore(add(_pPairing, 64), calldataload(pB))
                mstore(add(_pPairing, 96), calldataload(add(pB, 32)))
                mstore(add(_pPairing, 128), calldataload(add(pB, 64)))
                mstore(add(_pPairing, 160), calldataload(add(pB, 96)))

                // alpha1
                mstore(add(_pPairing, 192), alphax)
                mstore(add(_pPairing, 224), alphay)

                // beta2
                mstore(add(_pPairing, 256), betax1)
                mstore(add(_pPairing, 288), betax2)
                mstore(add(_pPairing, 320), betay1)
                mstore(add(_pPairing, 352), betay2)

                // vk_x
                mstore(add(_pPairing, 384), mload(add(pMem, pVk)))
                mstore(add(_pPairing, 416), mload(add(pMem, add(pVk, 32))))


                // gamma2
                mstore(add(_pPairing, 448), gammax1)
                mstore(add(_pPairing, 480), gammax2)
                mstore(add(_pPairing, 512), gammay1)
                mstore(add(_pPairing, 544), gammay2)

                // C
                mstore(add(_pPairing, 576), calldataload(pC))
                mstore(add(_pPairing, 608), calldataload(add(pC, 32)))

                // delta2
                mstore(add(_pPairing, 640), deltax1)
                mstore(add(_pPairing, 672), deltax2)
                mstore(add(_pPairing, 704), deltay1)
                mstore(add(_pPairing, 736), deltay2)


                let success := staticcall(sub(gas(), 2000), 8, _pPairing, 768, _pPairing, 0x20)

                isOk := and(success, mload(_pPairing))
            }

            let pMem := mload(0x40)
            mstore(0x40, add(pMem, pLastMem))

            // Validate that all evaluations ∈ F
            
            checkField(calldataload(add(_pubSignals, 0)))
            
            checkField(calldataload(add(_pubSignals, 32)))
            
            checkField(calldataload(add(_pubSignals, 64)))
            
            checkField(calldataload(add(_pubSignals, 96)))
            
            checkField(calldataload(add(_pubSignals, 128)))
            
            checkField(calldataload(add(_pubSignals, 160)))
            
            checkField(calldataload(add(_pubSignals, 192)))
            
            checkField(calldataload(add(_pubSignals, 224)))
            
            checkField(calldataload(add(_pubSignals, 256)))
            

            // Validate all evaluations
            let isValid := checkPairing(_pA, _pB, _pC, _pubSignals, pMem)

            mstore(0, isValid)
             return(0, 0x20)
         }
     }
 }
