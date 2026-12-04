// Fixture process used by HookManager integration tests.
// It reads the JSON payload that HookManager writes to stdin ({event, data})
// and then behaves according to the mode passed as argv[2].
import fs from "node:fs";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const raw = Buffer.concat(chunks).toString("utf8");

const mode = process.argv[2] ?? "echo";
const extra = process.argv[3];

function parsePayload() {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const payload = parsePayload();

function reply(value) {
  process.stdout.write(JSON.stringify(value));
}

switch (mode) {
  case "transform": {
    reply({
      data: {
        ...payload.data,
        args: { ...(payload.data?.args ?? {}), transformed: true },
        sawEvent: payload.event,
      },
    });
    break;
  }
  case "transform-second": {
    reply({
      data: {
        ...payload.data,
        args: {
          ...(payload.data?.args ?? {}),
          secondSawTransformed: payload.data?.args?.transformed === true,
        },
      },
    });
    break;
  }
  case "deny": {
    reply({ allowed: false, error: "blocked by fixture" });
    break;
  }
  case "deny-no-error": {
    reply({ allowed: false });
    break;
  }
  case "fail": {
    process.stderr.write("fixture exploded\n");
    process.exit(3);
    break;
  }
  case "bad-stdout": {
    process.stdout.write("this is not json");
    break;
  }
  case "env": {
    reply({
      data: {
        ...payload.data,
        leakedKey: process.env.PENGUIN_API_KEY ?? null,
        leakedGithub: process.env.GITHUB_TOKEN ?? null,
      },
    });
    break;
  }
  case "diagnostic-deny": {
    process.stdout.write("starting security hook\n");
    reply({ allowed: false, error: "denied after diagnostic" });
    break;
  }
  case "slow": {
    // Outlive the manager's timeoutMs, then finish on our own. HookManager
    // signals only the `sh` wrapper, so a hook that never exits would keep
    // the manager's promise pending forever.
    await new Promise((resolve) => setTimeout(resolve, 400));
    break;
  }
  case "record": {
    fs.appendFileSync(extra, `${payload.event}\n`);
    break;
  }
  case "record-data": {
    fs.appendFileSync(extra, `${JSON.stringify(payload.data)}\n`);
    break;
  }
  default: {
    process.stderr.write(`unknown fixture mode: ${mode}\n`);
    process.exit(2);
  }
}
