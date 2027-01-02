"""The testnet machine's tools (ops/testnet), without AWS: what the template says, that every service is started with options
that its program has, and what cloudshell.sh does and does not do, with a stand-in for the `aws` command. The tests live here
because this is the folder that CI runs."""

from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
TOOLS = ROOT / "ops" / "testnet"
COMMIT = "0123456789abcdef0123456789abcdef01234567"


def without_comments(text: str) -> str:
    return "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))


class Template(unittest.TestCase):
    text = without_comments((TOOLS / "stack.yaml").read_text())

    def block(self, name: str) -> str:
        found = re.search(rf"^  {name}:\n(.*?)(?=^  \w|^\w|\Z)", self.text, re.M | re.S)
        self.assertIsNotNone(found, name)
        return found[1]

    def test_no_yaml_shortcuts(self):
        """CloudFormation refuses anchors, aliases and merges, and only says so when somebody creates the stack."""
        bare = re.sub(r'"[^"]*"', '""', self.text)
        self.assertEqual(re.findall(r"(?:^|[\s\[{:,])[&*][A-Za-z]\w*|<<:", bare), [])

    def test_only_cloudfront_gets_in_and_only_to_the_relay(self):
        firewall = self.block("Firewall")
        inward, outward = firewall.split("SecurityGroupEgress:")
        self.assertEqual(re.findall(r"(?:From|To)Port: (\d+)", inward), ["8088", "8088"])
        self.assertIn("SourcePrefixListId: !Ref CloudFrontAddresses", inward)
        self.assertNotIn("Cidr", inward)
        self.assertEqual(re.findall(r"(?:From|To)Port: (\d+)", outward), ["443", "443"])

    def test_a_key_is_for_its_own_signer_and_nobody_else(self):
        for signer in ("Operator", "Relayer", "Automator", "Notary", "Deployer"):
            key, who = self.block(f"{signer}Key"), "!Ref Deployer" if signer == "Deployer" else f"!GetAtt {signer}Role.Arn"
            self.assertIn("KeySpec: ECC_SECG_P256K1", key)
            rules = {s: r for s, r in re.findall(r"- Sid: (\w+)\n(.*?)(?=- Sid|\Z)", key, re.S)}
            self.assertEqual(set(rules), {"AdministratorsManageIt", "NobodyElseSigns", "ItsSignerSignsDigests", "AndReadsThePublicHalf"})
            deny = rules["NobodyElseSigns"]
            self.assertIn("Effect: Deny", deny)
            self.assertIn('Action: ["kms:Sign", "kms:CreateGrant"]', deny)
            self.assertIn(f'ArnNotEquals: {{ "aws:PrincipalArn": {who} }}', deny)
            for allow in ("ItsSignerSignsDigests", "AndReadsThePublicHalf"):
                self.assertIn(f"Principal: {{ AWS: {who} }}", rules[allow])
            self.assertIn('"kms:MessageType": DIGEST', rules["ItsSignerSignsDigests"])

    def test_the_machine(self):
        settings = self.block("MachineSettings")
        self.assertIn("HttpTokens: required, HttpPutResponseHopLimit: 1", settings)
        machine = self.block("Machine")
        self.assertIn("Encrypted: true", machine)
        # Its only way to the world is the door, which has the firewall and the fixed address before the machine starts
        self.assertIn('NetworkInterfaces: [{ DeviceIndex: "0", NetworkInterfaceId: !Ref Door }]', machine)
        self.assertIn("GroupSet: [!GetAtt Firewall.GroupId]", self.block("Door"))
        self.assertIn("AddressOfDoor", re.search(r"DependsOn: \[(.*)\]", machine)[1])
        self.assertNotIn("MapPublicIpOnLaunch: true", self.text)
        self.assertNotIn("KeyName", self.text)  # no way in with a password or a key
        # In a zone that somebody chose: AWS picks any, and one of us-east-1's does not have this machine
        self.assertIn("AvailabilityZone: !Ref Zone", self.block("Subnet"))
        self.assertNotIn("Default", self.block("Zone"))
        # It may become its four signers, and nothing else: not whoever deploys
        may = re.findall(r"Resource: \[(.*)\]", self.block("MachineMaySign"))
        self.assertEqual(may, [", ".join(f"!GetAtt {signer}Role.Arn" for signer in ("Operator", "Relayer", "Automator", "Notary"))])
        self.assertEqual(re.findall(r"Action: (.*)", self.block("MachineMaySign")), ['"sts:AssumeRole"'])


class Services(unittest.TestCase):
    machine = (TOOLS / "machine.sh").read_text()
    # Each program's own list of options, or its help
    programs = {
        "price-endpoint": "oracle/src/bin/price_endpoint.rs",
        "notary": "oracle/src/bin/notary.rs",
        "relayer": "oracle/src/bin/relayer.rs",
        "threshold-signer": "vaults/threshold-signer/src/main.rs",
        "hft-engine": "bots/hft-engine-rust/src/main.rs",
    }

    def test_every_service_has_its_unit(self):
        named = set(re.findall(r"strawberryswap-[a-z]+@?", " ".join(re.findall(r"^(?:FIRST|PRICES|RELAY)=\((.*)\)", self.machine, re.M))))
        units = {p.name.removesuffix(".service") for p in (TOOLS / "units").glob("*.service")}
        self.assertEqual(named, units)

    def test_every_option_exists(self):
        seen = set()
        for unit in (TOOLS / "units").glob("*.service"):
            command = re.search(r"^ExecStart=(\S+) (.*)", unit.read_text(), re.M)
            program = Path(command[1]).name
            if program not in self.programs:
                continue
            seen.add(program)
            source = (ROOT / self.programs[program]).read_text()
            for option in re.findall(r"--[a-z0-9-]+", command[2]):
                self.assertIn(f'"{option}"', source, f"{unit.name}: {program} has no {option}")
        self.assertEqual(seen, set(self.programs))
        vault = (ROOT / self.programs["threshold-signer"]).read_text()
        for line in re.findall(r'^  vault \w+ "(.*)"$', self.machine, re.M):
            for option in re.findall(r"--[a-z0-9-]+", line):
                self.assertIn(f'"{option}"', vault, option)

    def test_the_relays_settings_are_ones_it_knows(self):
        """It refuses a setting that it does not know, and its prover needs a folder that somebody has made."""
        known = set(re.findall(r'`json:"(\w+)"`', (ROOT / "bots/automator/cmd/automator/main.go").read_text()))
        settings = re.search(r"jq -n --arg rpc.*?'\{(.*?)\}'", self.machine, re.S)[1]
        names = set(re.findall(r"(\w+): ", settings))
        self.assertGreaterEqual(names, {"pool", "vaultSocket", "zkey", "minSwaps", "stateFile"})
        self.assertLessEqual(names, known)
        folder = re.search(r'proverTmpDir: "/run/([^"]+)"', settings)[1]
        for unit in (TOOLS / "units/strawberryswap-relay.service", ROOT / "bots/automator/deploy/systemd/automator.service"):
            made = re.search(r"^RuntimeDirectory=(.*)", unit.read_text(), re.M)[1].split()
            self.assertIn(folder, made, unit.name)

    def test_the_guards_unit_is_not_hardened_like_the_others(self):
        """The hardening is for names that start with strawberryswap-, and takes away what these two need."""
        for name in ("strawberry-metadata-guard", "strawberry-build"):
            self.assertIn(name, self.machine)
            self.assertFalse(name.startswith("strawberryswap-"))


class Status(unittest.TestCase):
    """What `status` says about gas, on a machine whose services are well, with the chain that each test wants."""

    machine = (TOOLS / "machine.sh").read_text()
    who = {"RELAYER": "0x" + "a1" * 20, "OPERATOR": "0x" + "b2" * 20, "AUTOMATOR": "0x" + "c3" * 20}
    price = f"0x{1590 * 10**18:064x}{1_800_000_000:064x}"
    stand_ins = {
        "curl": rf"""#!/bin/bash
case "$*" in
  *eth_getBalance*) for one in $HAVE; do [[ $* != *"${{one%=*}}"* ]] || printf '{{"result":"%#x"}}' "${{one#*=}}"; done ;;
  *eth_gasPrice*) echo '{{"result":"{20_130_000:#x}"}}' ;;
  *eth_call*) echo '{{"result":"{price}"}}' ;;
  *eth_getBlockByNumber*) echo '{{"result":{{"timestamp":"{1_800_000_010:#x}"}}}}' ;;
  *ETHUSD*) echo '{{"price":"1590.00"}}' ;;
  *) printf 400 ;;
esac
""",
        "systemctl": "#!/bin/bash\n[ $1 = show ] && echo 0 || echo active\n",
        "id": "#!/bin/bash\necho 0\n",
    }

    def status(self, **test_eth: float) -> list[str]:
        with tempfile.TemporaryDirectory() as folder:
            at = Path(folder)
            (at / "bin").mkdir()
            for name, script in self.stand_ins.items():
                (at / "bin" / name).write_text(script)
                (at / "bin" / name).chmod(0o755)
            (at / "deployment.env").write_text("".join(f"{k}={v}\n" for k, v in {**self.who, "FEED": "0x" + "d4" * 20}.items()))
            here = self.machine.replace("ETC=/etc/strawberryswap", f"ETC={at}").replace("OPT=/opt/strawberryswap", f"OPT={at}")
            (at / "machine.sh").write_text(here)
            have = " ".join(f"{self.who[k]}={round(v * 1e18)}" for k, v in test_eth.items())
            done = subprocess.run(["bash", str(at / "machine.sh"), "status"], env={"PATH": f"{at / 'bin'}:/usr/bin:/bin", "HAVE": have}, capture_output=True, text=True, timeout=60)
        self.assertEqual((done.returncode, done.stderr), (0, ""))
        self.assertIn("on the chain: 1590.00 dollars, 10 seconds old", done.stdout.splitlines())
        return [line for line in done.stdout.splitlines() if "gas of the" in line]

    def test_it_says_for_how_long_there_are_prices(self):
        said = self.status(RELAYER=0.005, OPERATOR=0.0198, AUTOMATOR=0.0199)
        self.assertEqual(said, [
            f"gas of the prices: 0.0050 test ETH at {self.who['RELAYER']}, for about 7 hours",
            f"gas of the rebalancer: 0.0198 test ETH at {self.who['OPERATOR']}",
            f"gas of the relay: 0.0199 test ETH at {self.who['AUTOMATOR']}",
        ])

    def test_it_says_where_to_send_more_before_it_runs_out(self):
        said = self.status(RELAYER=0.0019, OPERATOR=0.0009, AUTOMATOR=0.0049)
        self.assertEqual(said[1::2], [
            f"SEND TEST ETH to {self.who[who]}: the gas of the {what} runs out"
            for who, what in {"RELAYER": "prices", "OPERATOR": "rebalancer", "AUTOMATOR": "relay"}.items()
        ])
        self.assertIn(", for about 2 hours", said[0])

    def test_a_node_that_does_not_answer_is_not_an_empty_account(self):
        said = self.status()
        self.assertEqual(said[0], f"gas of the prices: ? test ETH at {self.who['RELAYER']}, for about ? hours")
        self.assertEqual(len(said), 3)

    def test_its_numbers_are_the_services_own(self):
        """Two prices a minute, and twice what one transaction of each of the others may cost."""
        unit = {name: (TOOLS / f"units/strawberryswap-{name}.service").read_text() for name in ("prices", "rebalancer")}
        self.assertIn("--interval-ms 30000 ", unit["prices"])
        least = {who: float(x) for who, x in re.findall(r"(OPERATOR|AUTOMATOR) \w+ ([0-9.]+)", self.machine)}
        most = lambda gas, fee, text: int(re.search(gas, text)[1]) * int(re.search(fee, text)[1]) / 1e18
        self.assertGreaterEqual(least["OPERATOR"], 2 * most(r"--gas-limit (\d+)", r"--max-fee-wei (\d+)", unit["rebalancer"]))
        self.assertGreaterEqual(least["AUTOMATOR"], 2 * most(r"gasLimit: (\d+)", r"maxFeeWei: (\d+)", self.machine))


STAND_IN = r"""#!/bin/bash
# Answers what the test wrote down, and notes what was asked
echo "$*" >>"$NOTES"
echo "$AWS_REGION $AWS_DEFAULT_REGION" >>"$NOTES.regions"
case "$1 $2" in
  "cloudfront get-distribution") [ "$HERE" = 1 ] && echo site.example || { echo "NoSuchDistribution" >&2; exit 254; } ;;
  "cloudfront get-distribution-config") cat "$CONFIG" ;;
  "cloudfront update-distribution") while [ $# -gt 0 ]; do [ "$1" = --distribution-config ] && new=${2#file://}; shift; done
    jq -n --slurpfile c "$new" '{ETag: "E2", DistributionConfig: $c[0]}' >"$CONFIG.new" && mv "$CONFIG.new" "$CONFIG" ;;
  "sts get-caller-identity") case "$*" in *Account*) echo 111122223333 ;; *) echo arn:aws:sts::111122223333:assumed-role/Admin/me ;; esac ;;
  "iam get-role") echo arn:aws:iam::111122223333:role/path/Admin ;;
  "ssm get-parameter") echo ami-0123456789abcdef0 ;;
  "ec2 describe-managed-prefix-lists") echo pl-3b927c52 ;;
  "ec2 describe-instance-type-offerings") printf '%b\n' "${ZONES-us-east-1f\\tus-east-1-bos-1a\\tus-east-1b}" ;;
  "cloudformation describe-stacks")
    [ "$CREATED" = 1 ] || exit 254
    case "$*" in *StackStatus*) echo CREATE_COMPLETE ;; *Address*) echo 198.51.100.7 ;; *Machine*) echo i-0123456789abcdef0 ;; esac ;;
  "ssm send-command") echo id ;;
  "ssm get-command-invocation") case "$*" in *Status*) echo Success ;; *Output*) echo "relay: answers" ;; esac ;;
  "s3 sync") [[ $3 == s3://* ]] && mkdir -p "$4" && echo old >"$4/index.html"; true ;;
  *) true ;;
esac
"""


class CloudShell(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.at = Path(folder.name)
        (self.at / "bin").mkdir()
        (self.at / "bin/aws").write_text(STAND_IN)
        (self.at / "bin/aws").chmod(0o755)
        (self.at / "raw").mkdir()
        (self.at / "raw" / COMMIT).symlink_to(ROOT.parent)
        self.kept = self.at / ".strawberryswap"
        self.old = {"Id": "relay", "DomainName": "ec2-192-0-2-1.compute-1.amazonaws.com", "CustomOriginConfig": {"HTTPPort": 8080, "HTTPSPort": 443, "OriginProtocolPolicy": "http-only"}}
        self.config = {"Origins": {"Quantity": 2, "Items": [{"Id": "site", "DomainName": "bucket.s3.amazonaws.com"}, self.old]}, "Enabled": True, "Comment": "as it was"}
        (self.at / "config.json").write_text(json.dumps({"ETag": "E1", "DistributionConfig": self.config}))

    def run_step(self, *words: str, typed: str = "", here: bool = True, stack: bool = False, **more: str):
        (self.at / "notes").write_text("")
        env = {"PATH": f"{self.at / 'bin'}:/usr/bin:/bin", "HOME": str(self.at), "NOTES": str(self.at / "notes"), "CONFIG": str(self.at / "config.json"),
               "HERE": str(int(here)), "CREATED": str(int(stack)), "SITE": "site.example", "RAW": f"file://{self.at / 'raw'}", "PAUSE": "0", **more}
        done = subprocess.run(["bash", str(TOOLS / "cloudshell.sh"), *words], env=env, input=typed, capture_output=True, text=True, timeout=60)
        self.asked = (self.at / "notes").read_text().splitlines()
        return done

    def wrote(self) -> list[str]:
        """What it asked AWS that is not just reading."""
        reads = re.compile(r"\S+ (get-|describe-|list-)|s3 sync s3://|cloudfront wait ")
        return [a for a in self.asked if not reads.match(a)]

    def test_in_the_wrong_account_it_only_looks(self):
        (self.kept).mkdir()
        (self.kept / "commit").write_text(COMMIT)
        for step in (["use", COMMIT], ["create"], ["deploy"], ["prices"], ["relay"], ["switch"], ["back"], ["delete"], ["status"], ["stop", "prices"]):
            done = self.run_step(*step, here=False, stack=True, typed="yes\n")
            self.assertIn("RESULT: WRONG ACCOUNT", done.stdout, step)
            self.assertEqual(done.returncode, 1)
            self.assertEqual([a.split(" --")[0] for a in self.asked], ["cloudfront get-distribution"], step)

    def test_wherever_cloudshell_was_opened_it_works_in_one_region(self):
        """CloudShell sets AWS_REGION to the region of its page, and the CLI prefers it to AWS_DEFAULT_REGION."""
        self.run_step("use", COMMIT, AWS_REGION="eu-west-3", AWS_DEFAULT_REGION="eu-west-3")
        self.run_step("create", typed="yes\n", AWS_REGION="eu-west-3", AWS_DEFAULT_REGION="eu-west-3")
        self.assertEqual(set((self.at / "notes.regions").read_text().splitlines()), {"us-east-1 us-east-1"})

    def test_create_shows_everything_and_a_no_creates_nothing(self):
        self.assertIn("RESULT: RIGHT ACCOUNT 111122223333", self.run_step("use", COMMIT).stdout)
        done = self.run_step("create", typed="no\n")
        self.assertIn("RESULT: NOTHING DONE", done.stdout)
        self.assertEqual(self.wrote(), [])
        resources = (TOOLS / "stack.yaml").read_text().split("\nResources:")[1].split("\nOutputs:")[0]
        for kind in set(re.findall(r"Type: AWS::(\S+)", resources)):
            self.assertRegex(done.stdout, rf"\d+ {kind}\n")
        # and with a yes, the key of the deployer is for the role itself, path included, not for this session of it
        self.run_step("create", typed="yes\n")
        created = [a for a in self.asked if a.startswith("cloudformation create-stack")]
        self.assertEqual(len(created), 1)
        self.assertIn("ParameterKey=Deployer,ParameterValue=arn:aws:iam::111122223333:role/path/Admin", created[0])
        # and the machine goes to a zone that has its type: an ordinary one of the region, not a local one
        asked = next(a for a in self.asked if a.startswith("ec2 describe-instance-type-offerings"))
        kind = re.search(r"Values=(\S+)", asked)[1]
        self.assertIn(f"ParameterKey=Zone,ParameterValue=us-east-1b ParameterKey=InstanceType,ParameterValue={kind} ", created[0])

    def test_without_a_zone_that_has_the_machine_nothing_is_created(self):
        self.run_step("use", COMMIT)
        for zones in ("", "None", "us-east-1-bos-1a"):
            done = self.run_step("create", typed="yes\n", ZONES=zones)
            self.assertIn("RESULT: THIS ROLE CANNOT DO IT", done.stdout, zones)
            self.assertEqual(self.wrote(), [], zones)

    def test_switch_moves_one_origin_and_back_returns_it(self):
        key = "ab" * 74

        class Public(BaseHTTPRequestHandler):  # CloudFront, once it points to the new machine
            def do_GET(self):
                self.answer(200, json.dumps({"relayKey": key}).encode())

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.answer(400, b"")

            def answer(self, code, body):
                self.send_response(code)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Public)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        public = {"PUBLIC": f"http://127.0.0.1:{server.server_port}", "NO_PROXY": "127.0.0.1", "stack": True}
        self.kept.mkdir()
        for name, content in {"commit": COMMIT, "421614.json": "{}", "relay.key": key}.items():
            (self.kept / name).write_text(content)

        done = self.run_step("switch", typed="no\n", **public)
        self.assertIn("RESULT: NOTHING DONE", done.stdout)
        self.assertEqual([a.split(" --")[0] for a in self.wrote()], ["ssm send-command"])  # it asked the machine how it is

        done = self.run_step("switch", typed="yes\n", **public)
        self.assertIn("RESULT: SWITCHED\n", done.stdout, done.stdout + done.stderr)
        self.assertTrue((self.kept / "site-v1/index.html").exists())
        now = json.loads((self.at / "config.json").read_text())["DistributionConfig"]
        moved = {**self.old, "DomainName": "ec2-198-51-100-7.compute-1.amazonaws.com", "CustomOriginConfig": {"HTTPPort": 8088, "HTTPSPort": 443, "OriginProtocolPolicy": "http-only"}}
        self.assertEqual(now, {**self.config, "Origins": {"Quantity": 2, "Items": [self.config["Origins"]["Items"][0], moved]}})

        # without the key that `relay` said there is nothing to compare with, so nothing is changed
        (self.kept / "relay.key").unlink()
        self.assertIn("DOES NOT KNOW THE RELAY'S KEY", self.run_step("switch", typed="yes\n", **public).stdout)
        self.assertFalse(any(a.startswith("cloudfront update") for a in self.asked))
        # another relay's key on the public address is not taken for ours
        (self.kept / "relay.key").write_text("cd" * 74)
        self.assertIn("IS NOT WHAT ANSWERS", self.run_step("switch", typed="yes\n", **public).stdout)
        # and nobody removes the machine while the site uses it
        self.assertIn("THE SITE STILL USES THIS MACHINE", self.run_step("delete", typed="yes\n", stack=True).stdout)
        self.assertEqual(self.wrote(), [])

        done = self.run_step("back", typed="yes\n", stack=True)
        self.assertIn("RESULT: BACK ON VERSION 1", done.stdout)
        self.assertEqual(json.loads((self.at / "config.json").read_text())["DistributionConfig"], self.config)


if __name__ == "__main__":
    unittest.main()
