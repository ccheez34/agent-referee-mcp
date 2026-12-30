// A stand-in for the owner's approvals page, over https on this computer: its key at /pubkey and its records at /approvals,
// under a certificate that is made here and thrown away. A process trusts it when NODE_EXTRA_CA_CERTS names its file.
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:https";

/** A certificate for localhost, made here and thrown away with the test (DER by hand, so no other program is needed). */
function certificate() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
    const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
    return Buffer.concat([Buffer.from([tag, ...length]), body]);
  };
  const oid = (h) => der(6, Buffer.from(h, "hex"));
  const name = der(48, der(49, der(48, oid("550403"), der(12, Buffer.from("a made-up page")))));
  const time = (ms) => der(24, Buffer.from(new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, "")));
  const algorithm = der(48, oid("2a8648ce3d040302"));
  const extension = (id, value) => der(48, oid(id), der(4, value));
  const body = der(48, der(160, der(2, [2])), der(2, [1, ...randomBytes(8)]), algorithm, name, der(48, time(Date.now() - 3_600_000), time(Date.now() + 86_400_000)), name, publicKey.export({ format: "der", type: "spki" }),
    der(163, der(48, extension("551d13", der(48, der(1, [255]))), extension("551d11", der(48, der(130, Buffer.from("localhost")))))));
  const whole = der(48, body, algorithm, der(3, [0], sign("sha256", body, privateKey)));
  return { cert: `-----BEGIN CERTIFICATE-----\n${whole.toString("base64").replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE-----\n`, key: privateKey.export({ format: "pem", type: "pkcs8" }) };
}

/** Starts the page. `key` signs its records (helpers.mjs, keypair and signDoc); `records` may change while it runs. */
export async function standInPage({ key, records = [], certificateFile }) {
  const made = certificate();
  writeFileSync(certificateFile, made.cert);
  const server = createServer(made, (req, res) => {
    const body = req.url === "/pubkey" ? { public_key: key.pub } : req.url === "/approvals" ? { approvals: records } : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise((done) => server.listen(0, "localhost", done)); // whichever address that name has here
  return { server, address: `https://localhost:${server.address().port}` };
}
