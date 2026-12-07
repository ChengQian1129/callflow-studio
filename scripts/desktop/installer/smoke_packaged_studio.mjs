import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [playwright, install, capture, scratch] = process.argv.slice(2);
const { _electron } = await import(pathToFileURL(playwright));
const app = await _electron.launch({
  executablePath: join(install, 'Callflow Studio.exe'),
  cwd: install,
  args: ['--data-dir', join(scratch, 'project')],
  timeout: 60_000,
});
try {
  const page = await app.firstWindow({ timeout: 45_000 });
  await page.getByRole('button', { name: 'Case actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Import PCAP', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Import PCAP' });
  await dialog.getByLabel('Capture file', { exact: true }).setInputFiles(capture);
  const successful = suffix => page.waitForResponse(response =>
    response.ok() && new URL(response.url()).pathname.endsWith(suffix));
  const [listed] = await Promise.all([
    successful('/messages'), dialog.getByRole('button', { name: 'Decode capture' }).click(),
  ]);
  const { messages } = await listed.json();
  assert.equal(messages.length, 1);
  const [message] = messages;
  assert.equal(message.protocol, 'ICMP');
  assert.deepEqual(message.frames, [1]);
  const [preview] = await Promise.all([
    successful('/preview'),
    dialog.getByRole('button', { name: 'Preview ' + message.messageName + ', frame 1', exact: true }).click(),
  ]);
  const { steps } = await preview.json();
  const selected = steps.find(step => step.capture?.messageIds.includes(message.id));
  const { source, target } = selected.capture.nodeParticipants;
  assert.notEqual(source.id, target.id);
  assert.equal(source.label, '192.0.2.10');
  assert.equal(target.label, '198.51.100.20');
  assert(!source.role && !target.role);
  console.log('The installed app decoded the probe and showed both observed IPv4 endpoints.');
} finally {
  await app.close();
}

