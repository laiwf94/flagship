// A small shop service that reads its flags through the accessors that
// flagship codegen generated from flags.yaml. A misspelt or removed flag is a
// compile error here, and checkoutTheme() can only return a theme the file
// declares, so the switch below is exhaustive.
import { FlagshipClient } from '@flagship/node';
import { serverFlags } from './flags.ts';

// A type alias rather than an interface, so it is assignable to the SDK's context.
type Shopper = { key: string; email: string };

const shoppers: Shopper[] = [
  { key: 'staff-1', email: 'sam@example.com' },
  { key: 'customer-1', email: 'alex@mail.test' },
];

const client = new FlagshipClient({
  sdkKey: process.env.FLAGSHIP_SDK_KEY ?? '',
  baseUrl: process.env.FLAGSHIP_URL ?? 'http://localhost:8080',
});
const flags = serverFlags(client);

function layout(shopper: Shopper): string {
  const theme = flags.checkoutTheme(shopper, 'classic');
  switch (theme) {
    case 'classic':
      return 'classic checkout';
    case 'compact':
      return 'compact checkout';
  }
}

function report(reason: string): void {
  const lines = shoppers.map((s) => {
    const search = flags.searchV2(s, false) ? 'search v2' : 'search v1';
    return `${s.key}: ${search}, ${layout(s)}`;
  });
  console.log(`[shop] ${reason} (ruleset v${client.version}): ${lines.join('; ')}`);
}

client.on('error', (e: Error) => {
  console.log(`[shop] error ${e.message}`);
});
await client.ready();
report('ready');
client.on('change', () => {
  report('change');
});

const stop = (): void => {
  void client.close().then(() => process.exit(0));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
