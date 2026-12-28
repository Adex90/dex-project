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
    uint256 constant deltax1 = 14083814118964192345477888171920694321264846992410683235505288969547517413414;
    uint256 constant deltax2 = 4545088917257205578042067940208682986034758712599996036839011830348172172363;
    uint256 constant deltay1 = 7435721431823034307325868478733832048917246837375822663747352520257677981369;
    uint256 constant deltay2 = 8376984765066470033247840684047156162820337802663352579942020096772218076198;

    
    uint256 constant IC0x = 1854463496400785880361431570728823082119145442026835938064990042059159799803;
    uint256 constant IC0y = 4691720368319264332888784520960245885348712699146866797783664574625160615974;
    
    uint256 constant IC1x = 13100945158406352478106732857935704787367048167500346816997480191323657346811;
    uint256 constant IC1y = 18903298992316941105859612299026591715901208506438254497429904388096059970910;
    
    uint256 constant IC2x = 1955717619732637082153748495835133738505027886710662814028992204687899130913;
    uint256 constant IC2y = 11114804626970799598246282584515505340035394252050689201356278102764793323839;
    
    uint256 constant IC3x = 6486690894999131405487706983824794881967720999233503968897683460066115828424;
    uint256 constant IC3y = 186294127234015522684938431726522734290376280376540009395303583707647307605;
    
    uint256 constant IC4x = 20040366288907366996982423186423971071050547825478773136890594294525316895047;
    uint256 constant IC4y = 3407965455955564756095917247005670944660620441243237406536640075451257545250;
    
    uint256 constant IC5x = 16190881518566169193271440658208539579268375238076522993436265946020334227495;
    uint256 constant IC5y = 3797971206619930423301946261326257069142949806667489907244497159812241609500;
    
    uint256 constant IC6x = 15918225786752065111129239213999710368144025409232387016348327181504534345050;
    uint256 constant IC6y = 12255476353474509097886973058674988826932714591562922209429036189996741910053;
    
    uint256 constant IC7x = 17324669851023204115886773366232721860480736526257884108003649651082731423472;
    uint256 constant IC7y = 4076586781494576676364291986157910287625971271649889550650277415309595371582;
    
    uint256 constant IC8x = 8309165479282621436880575111265503619226566570300457998007092154317769710310;
    uint256 constant IC8y = 6891060698300936462570725197270487550579973757298512075084295679514618356410;
    
    uint256 constant IC9x = 18262443288378997451396857408884256121205997555161709849421775982055335908769;
    uint256 constant IC9y = 12811580618115638662557059936322278789535570454064350169515550737856236949964;
    
    uint256 constant IC10x = 7309700340582972655533553829183973404215463309171579261723823875621545507226;
    uint256 constant IC10y = 19770002320913885996328406835322141483685049835592362758924517226403128055394;
    
    uint256 constant IC11x = 555505158999108936996176908182986444023398169584284903515761281315460067017;
    uint256 constant IC11y = 4437857650250591707786578270263240086476174574214562682217297912571424456583;
    
    uint256 constant IC12x = 5214187601928527097246411110472387214543057537644823902314581496120841000871;
    uint256 constant IC12y = 20071438623700749397772575735324541779341186569590264972450272783775008282656;
    
    uint256 constant IC13x = 7761212552514802205885285707800286045954882511507047193918305185203643027614;
    uint256 constant IC13y = 8585680122899847416273704715621171252434754390975224427354166618209938764567;
    
    uint256 constant IC14x = 692023408574741054807374610592328692145788705026814515127957265169926957440;
    uint256 constant IC14y = 9666242122544390733587439199432640755307476791212209559663873732039657922436;
    
    uint256 constant IC15x = 18000814329534097860622080905273015375941456614172549585439400688632260684310;
    uint256 constant IC15y = 13901968278800399951207900879391871628935912059812873776994385465818802813837;
    
    uint256 constant IC16x = 19882550144916970758116891050015339133643562991632490578934348629806347767802;
    uint256 constant IC16y = 19334367571934397504921195755703806979387280791604023662876475328865318882399;
    
    uint256 constant IC17x = 9771584700809795480795126977168980988899077292184985865295516955177106047060;
    uint256 constant IC17y = 15588893014185995096782918386693590552965111209040487757841857537375281442274;
    
    uint256 constant IC18x = 156181945145603218708414521099220229904306584740681402950163981441783781611;
    uint256 constant IC18y = 1308594576179447117246092356080418188721153437170204453539398018518473530421;
    
    uint256 constant IC19x = 6899127779606549303035998863321250442122422406745954455236174652112559266938;
    uint256 constant IC19y = 18967682852700685547698239300021891344058429749742640255730214008329647311276;
    
    uint256 constant IC20x = 19241568233200637224461313573797101191016021052452291657955279089249069000580;
    uint256 constant IC20y = 1779978159149356468496861119358204404644298123551180977264685093700786385461;
    
    uint256 constant IC21x = 2381850526115984461640909264840464090173063019518105416287335136168441870145;
    uint256 constant IC21y = 5801862184743043117678045351163537213186894628034562291578012845079756545407;
    
    uint256 constant IC22x = 738637349554653454750174424264767241472555771141067103798098002462964291065;
    uint256 constant IC22y = 15793153128014257930233581758235668612584995976401084451359075751360375397991;
    
    uint256 constant IC23x = 5777950000997476849405754795622365399288042764232536785140157350061196759921;
    uint256 constant IC23y = 13339623175554218005158453810859717692562990512193217329435214829608711505983;
    
    uint256 constant IC24x = 16964949530438395464517279159331318545731934756709884588272214713443391361345;
    uint256 constant IC24y = 19621918095431294489173656060764326093862034164011881099799946609321265404415;
    
    uint256 constant IC25x = 11610932773738778582204961344364655150387851167504643946992903576180453685379;
    uint256 constant IC25y = 12781340818182120231508902271004648093450607020571905039058116731934419230202;
    
 
    // Memory data
    uint16 constant pVk = 0;
    uint16 constant pPairing = 128;

    uint16 constant pLastMem = 896;

    function verifyProof(uint[2] calldata _pA, uint[2][2] calldata _pB, uint[2] calldata _pC, uint[25] calldata _pubSignals) public view returns (bool) {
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
                
                g1_mulAccC(_pVk, IC22x, IC22y, calldataload(add(pubSignals, 672)))
                
                g1_mulAccC(_pVk, IC23x, IC23y, calldataload(add(pubSignals, 704)))
                
                g1_mulAccC(_pVk, IC24x, IC24y, calldataload(add(pubSignals, 736)))
                
                g1_mulAccC(_pVk, IC25x, IC25y, calldataload(add(pubSignals, 768)))
                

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
            
            checkField(calldataload(add(_pubSignals, 672)))
            
            checkField(calldataload(add(_pubSignals, 704)))
            
            checkField(calldataload(add(_pubSignals, 736)))
            
            checkField(calldataload(add(_pubSignals, 768)))
            

            // Validate all evaluations
            let isValid := checkPairing(_pA, _pB, _pC, _pubSignals, pMem)

            mstore(0, isValid)
             return(0, 0x20)
         }
     }
 }
