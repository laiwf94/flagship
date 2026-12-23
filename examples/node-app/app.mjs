// A tiny service that asks flagship whether 1,000 users get the new checkout,
// using the Node SDK. It evaluates locally and reprints on every change, with
// the checksum of the ruleset it verified. FLAGSHIP_FLAG picks another flag;
// SIGUSR1 makes it evaluate and print again without a change, as
// examples/relay.sh uses it to show the app still answering in an outage.
// It prints the instance id it heartbeats with, and for a change the server
// traced, the traceparent of the fan-out that delivered it, as
// examples/observability.sh uses them.
import { FlagshipClient } from '@flagship/node';

const flag = process.env.FLAGSHIP_FLAG ?? 'new-checkout';
const users = Array.from({ length: 1000 }, (_, i) => ({ key: `user-${i}` }));
const client = new FlagshipClient({
  sdkKey: process.env.FLAGSHIP_SDK_KEY ?? '',
  baseUrl: process.env.FLAGSHIP_URL ?? 'http://localhost:8080',
});

let firstGroup;

function report(reason) {
  const on = users.filter((u) => client.boolVariation(flag, u, false)).map((u) => u.key);
  let note = '';
  if (on.length > 0 && on.length < users.length) {
    if (firstGroup === undefined) firstGroup = new Set(on);
    else if (on.length > firstGroup.size) {
      const kept = [...firstGroup].filter((k) => on.includes(k)).length;
      note = `; ${kept} of the first ${firstGroup.size} are still on`;
    }
  }
  console.log(
    `[app] ${reason}: ${flag} is on for ${on.length}/1000 users${note} (ruleset v${client.version}, checksum ${client.checksum})`,
  );
}

client.on('status', (s) => console.log(`[app] status ${s}`));
client.on('error', (e) => console.log(`[app] error ${e.message}`));
await client.ready();
console.log(`[app] instance ${client.instanceId}`);
report('ready');
client.on('change', (c) => {
  if (!c.flags.includes(flag)) return;
  if (c.traceparent !== undefined)
    console.log(`[app] received v${c.version} in trace ${c.traceparent}`);
  report('change');
});

const stop = async () => {
  await client.close();
  process.exit(0);
};
process.on('SIGUSR1', () => {
  report(`asked (status ${client.status})`);
});
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
