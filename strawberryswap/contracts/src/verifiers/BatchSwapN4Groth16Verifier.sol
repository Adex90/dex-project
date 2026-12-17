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

contract BatchSwapN4Groth16Verifier {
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
    uint256 constant deltax1 = 18805622009612349688320801813972488945323172386101511496098892541460509024880;
    uint256 constant deltax2 = 2385718591817577766442238728572582917356305316243909625111883222503217863831;
    uint256 constant deltay1 = 10238602572179483178350918260097699171746496892192396284809751176013554888800;
    uint256 constant deltay2 = 15660452933707266177423380923543583649594854430894018196898266093798417850615;

    
    uint256 constant IC0x = 13024673965132015916516459064807441057964925756853361080211025525337617595904;
    uint256 constant IC0y = 10751802025132067215575856052403773296250644523410821321808279363751931290731;
    
    uint256 constant IC1x = 11300433348319358322560997757320871030201108690495568949415607994101456936779;
    uint256 constant IC1y = 4217844314597351079114151288644863711283309597394919790288750560407820310228;
    
    uint256 constant IC2x = 17914450948301511435330812816323206592181222659867963120318920482411722041604;
    uint256 constant IC2y = 19878821435703761071660075658115547357686793926270801689933032609296981580155;
    
    uint256 constant IC3x = 5427245823265374027091253599479648811977855560054588416067488308238079001481;
    uint256 constant IC3y = 13947433649347362722061681896517520687071409106927966389141285783114580863513;
    
    uint256 constant IC4x = 9016280109051234755598121065641389165131679225112553972432884092047576172209;
    uint256 constant IC4y = 580471392234673165988158326484781821599686396535678845577184504614229575678;
    
    uint256 constant IC5x = 7784797098609654739132887467795099507570575234578765543189479974543566482694;
    uint256 constant IC5y = 21636710081419779129806161026532316824559399738978670305697606896040016661984;
    
    uint256 constant IC6x = 15579639267476103592489063075427197996658607281160512963121470846260820047387;
    uint256 constant IC6y = 564518591210053674908777471455825799907325036245672650583900826688368057211;
    
    uint256 constant IC7x = 15489600215272916332727952264251592935202203313024811807244470635892189394345;
    uint256 constant IC7y = 17086912561482213872679607193900362062239774534303535174325685029147530553583;
    
    uint256 constant IC8x = 12935111804550118549424655346560951664201593888083570392884302607693628216452;
    uint256 constant IC8y = 1255541688385977815854359983237523141355269320525439320820601065470270312499;
    
    uint256 constant IC9x = 9394449164810017650440775572772301543738055015533644571544296831106238927406;
    uint256 constant IC9y = 6686750980463339141318079489445292098316419150730363677474085558010011776903;
    
    uint256 constant IC10x = 7107384552036339400785713514334812118277244225608728615165927026838215142754;
    uint256 constant IC10y = 17422570452206868447135395664688249940890413220052900954321181380246911585382;
    
    uint256 constant IC11x = 19596056794808992030722116690162031224627092453048234320014818254371377750094;
    uint256 constant IC11y = 12904774182067298912943757386691167730113582902035510886808523411313425850757;
    
    uint256 constant IC12x = 18942803905660798673050007407227777455721494931780024805868345861966300458667;
    uint256 constant IC12y = 15709152806735838412653767637112468543647153878141166096045219592588574926985;
    
    uint256 constant IC13x = 9094614531665629231161030475958010475312171321089656954583150896146342332863;
    uint256 constant IC13y = 13968585831420095436925174463388809280895051598695643838921453676174802265875;
    
    uint256 constant IC14x = 3842382880404284833285857814309072297652523244758247926903387518990992884150;
    uint256 constant IC14y = 18312928686984738562623737500896462768849001249533908634330343399073417907016;
    
    uint256 constant IC15x = 851398598246156383357780934927432365548231096797822233106784422337308815475;
    uint256 constant IC15y = 1094384175738589016496054004974527212247180818695988720145348684699252961204;
    
    uint256 constant IC16x = 13449532007634833857946248551224768155784404876276648802440301072587186805531;
    uint256 constant IC16y = 18055762546913039015506945988046115944607532280867837717669281632720369159203;
    
 
    // Memory data
    uint16 constant pVk = 0;
    uint16 constant pPairing = 128;

    uint16 constant pLastMem = 896;

    function verifyProof(uint[2] calldata _pA, uint[2][2] calldata _pB, uint[2] calldata _pC, uint[16] calldata _pubSignals) public view returns (bool) {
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
                
                g1_mulAccC(_pVk, IC10x, IC10y, calldataload(add(pubSignals, 288)))
                
                g1_mulAccC(_pVk, IC11x, IC11y, calldataload(add(pubSignals, 320)))
                
                g1_mulAccC(_pVk, IC12x, IC12y, calldataload(add(pubSignals, 352)))
                
                g1_mulAccC(_pVk, IC13x, IC13y, calldataload(add(pubSignals, 384)))
                
                g1_mulAccC(_pVk, IC14x, IC14y, calldataload(add(pubSignals, 416)))
                
                g1_mulAccC(_pVk, IC15x, IC15y, calldataload(add(pubSignals, 448)))
                
                g1_mulAccC(_pVk, IC16x, IC16y, calldataload(add(pubSignals, 480)))
                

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
            
            checkField(calldataload(add(_pubSignals, 288)))
            
            checkField(calldataload(add(_pubSignals, 320)))
            
            checkField(calldataload(add(_pubSignals, 352)))
            
            checkField(calldataload(add(_pubSignals, 384)))
            
            checkField(calldataload(add(_pubSignals, 416)))
            
            checkField(calldataload(add(_pubSignals, 448)))
            
            checkField(calldataload(add(_pubSignals, 480)))
            

            // Validate all evaluations
            let isValid := checkPairing(_pA, _pB, _pC, _pubSignals, pMem)

            mstore(0, isValid)
             return(0, 0x20)
         }
     }
 }
