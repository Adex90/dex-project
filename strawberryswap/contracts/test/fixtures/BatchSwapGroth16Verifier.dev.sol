// ⚠ DEV-ONLY VERIFICATION KEY — generated from a single-party local setup (scripts/setup-dev.mjs).
// Anyone holding that setup's toxic waste can forge proofs. TESTNET ONLY: deployed solely by
// contracts/script/DeployTestnet.s.sol (Arbitrum Sepolia, chain 421614, or anvil), whose on-chain
// TestnetDisclosure names it. NEVER deploy to mainnet or anywhere value is at stake.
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

contract BatchSwapGroth16Verifier {
    // Scalar field size
    uint256 constant r    = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    // Base field size
    uint256 constant q   = 21888242871839275222246405745257275088696311157297823662689037894645226208583;

    // Verification Key data
    uint256 constant alphax  = 18752954448935957357869001078573279539427021246981779130052778562068971102823;
    uint256 constant alphay  = 14765016589322157310766835691935122864818769487251823797913167309213108647282;
    uint256 constant betax1  = 7171584636478323182581345472221595379356019238799615495441953370305579107834;
    uint256 constant betax2  = 12907670238366775629466831187050450804214207762179199515151515499757008615544;
    uint256 constant betay1  = 7474103514409595311187472679457368054936199453927841742738472135235987994565;
    uint256 constant betay2  = 1342613450841556627192373132272325902446326792751712485562651991717372095179;
    uint256 constant gammax1 = 11559732032986387107991004021392285783925812861821192530917403151452391805634;
    uint256 constant gammax2 = 10857046999023057135944570762232829481370756359578518086990519993285655852781;
    uint256 constant gammay1 = 4082367875863433681332203403145435568316851327593401208105741076214120093531;
    uint256 constant gammay2 = 8495653923123431417604973247489272438418190587263600148770280649306958101930;
    uint256 constant deltax1 = 8212114003147782742630061689539379578673697206921816483181501535834665874858;
    uint256 constant deltax2 = 13774121972264345155553908865449821542873806971251680127609558899840947528121;
    uint256 constant deltay1 = 19423769321360010050465454439942588023845918294376143102367702301525494661636;
    uint256 constant deltay2 = 16070228823765097847834915338622437927622585202542086600356824097275235111168;

    
    uint256 constant IC0x = 4083428573044301521456516576773787989987734784177451174635375786757428090852;
    uint256 constant IC0y = 19657709633578816782612959899168740063914833435297103775638019767969522941840;
    
    uint256 constant IC1x = 20503432963649842024392627669825146079168921996432124830036809240108161287763;
    uint256 constant IC1y = 2659975684492744458998404722427418628396312016598082576437181727567218943675;
    
    uint256 constant IC2x = 2148150163087376941059697206968581524424999052320852444885522712021552586313;
    uint256 constant IC2y = 13586378773847744183311785625048113485411142197957844282708945952913721055220;
    
    uint256 constant IC3x = 4406404748570811799648557557406386973630285040452118195080688385449601219514;
    uint256 constant IC3y = 18874797765148773194061344170358625437402536465421194968612922715500509975302;
    
    uint256 constant IC4x = 1926063033924854101084972599293516863273746734594034080352069733592929748755;
    uint256 constant IC4y = 16902629270037258169741672056992530174762727060226468213626962209676262725595;
    
    uint256 constant IC5x = 12308788434235176332216509485247891012596290991366092579160524794411721788672;
    uint256 constant IC5y = 21870573128415953612711615155430085917864579713294031491539373459220689375599;
    
    uint256 constant IC6x = 1172028162557536755084948610168937588980071699484249103404883396133950305122;
    uint256 constant IC6y = 20746112347033019278268412673056890162472084007043528791635465073531189228065;
    
    uint256 constant IC7x = 21817132799586160851229356050929401699422814363230349007614131935156947463557;
    uint256 constant IC7y = 2804580919640652465149595094031507378956022278673034995644143224579882124811;
    
    uint256 constant IC8x = 10764248503727599340806167438449933965096126887941385047100332214837071442589;
    uint256 constant IC8y = 9834059942745380111390123618918282811307549488378510177587632711836111655698;
    
    uint256 constant IC9x = 14043413521175678152592982511868814712942139371931859969132575778297851204565;
    uint256 constant IC9y = 15427203177377476848829886956446172813435917930558104878112107436813057316703;
    
    uint256 constant IC10x = 19007783711861473004113813746812086059915940288595917202059412332971188450812;
    uint256 constant IC10y = 15230858815906578018798684633705328319190093346099900098430726679098889693776;
    
    uint256 constant IC11x = 20516048803180051823467371636117234877607522465830766336170138593571808205149;
    uint256 constant IC11y = 13950841053103003584769603158457024935215177662982251691028267643840055332867;
    
    uint256 constant IC12x = 14841420896962477803447555635619329251157328771501758025995058051782312771331;
    uint256 constant IC12y = 16572401146395349807636026157810070931554652255247228456773223446493089331741;
    
    uint256 constant IC13x = 9151390634646277407358568739044502506354958748658050691182573352715646066328;
    uint256 constant IC13y = 5754281414612138544631119264368042400928936067708399543795936632894836632751;
    
    uint256 constant IC14x = 4902673487099497672546924484602331237753538340290697533800956508256864190756;
    uint256 constant IC14y = 5127548811813638528629058747999371860626556457923322504390032905914379068758;
    
    uint256 constant IC15x = 11929990408000260132482499144911856740677841701300783314745651447613086000178;
    uint256 constant IC15y = 11723384292815765277093609069492788285467439280278732178914306794094131761731;
    
    uint256 constant IC16x = 4182142782700256346477395616455407063978066391369260048167833353604344316620;
    uint256 constant IC16y = 9316567252610512003567065732157919998566702721493888529544040186540520974826;
    
    uint256 constant IC17x = 17405759151711601193951707538020483349655194626256106790561128735653294365916;
    uint256 constant IC17y = 7719257153663193054198429966205869912188351679529067001005484672427982245128;
    
    uint256 constant IC18x = 11477396148888732265854100561245873682122150792234504404479517359120250468208;
    uint256 constant IC18y = 18195012196742697439026506768074151828821576942466503218466967406189492965509;
    
    uint256 constant IC19x = 6173974522477232344163861819980001903932870781431003984687674075401852728209;
    uint256 constant IC19y = 10119124799157225600399820715598687277343015976554303641431353439526841115291;
    
    uint256 constant IC20x = 16904605572101137734500242277243040891288890119745455957910231980018793000743;
    uint256 constant IC20y = 4531733823506617779094113487604849634052976000681068059133906094091867021064;
    
    uint256 constant IC21x = 19005109092909493529618199320089146487300663281900086751421877732749786965214;
    uint256 constant IC21y = 1510257954745727134710371295570257257015366161162020629067340494843581852481;
    
 
    // Memory data
    uint16 constant pVk = 0;
    uint16 constant pPairing = 128;

    uint16 constant pLastMem = 896;

    function verifyProof(uint[2] calldata _pA, uint[2][2] calldata _pB, uint[2] calldata _pC, uint[21] calldata _pubSignals) public view returns (bool) {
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
                
                g1_mulAccC(_pVk, IC17x, IC17y, calldataload(add(pubSignals, 512)))
                
                g1_mulAccC(_pVk, IC18x, IC18y, calldataload(add(pubSignals, 544)))
                
                g1_mulAccC(_pVk, IC19x, IC19y, calldataload(add(pubSignals, 576)))
                
                g1_mulAccC(_pVk, IC20x, IC20y, calldataload(add(pubSignals, 608)))
                
                g1_mulAccC(_pVk, IC21x, IC21y, calldataload(add(pubSignals, 640)))
                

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
            
            checkField(calldataload(add(_pubSignals, 512)))
            
            checkField(calldataload(add(_pubSignals, 544)))
            
            checkField(calldataload(add(_pubSignals, 576)))
            
            checkField(calldataload(add(_pubSignals, 608)))
            
            checkField(calldataload(add(_pubSignals, 640)))
            

            // Validate all evaluations
            let isValid := checkPairing(_pA, _pB, _pC, _pubSignals, pMem)

            mstore(0, isValid)
             return(0, 0x20)
         }
     }
 }
