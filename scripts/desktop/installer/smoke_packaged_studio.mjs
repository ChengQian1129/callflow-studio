import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [playwright, install, capture, multiSection, scratch] = process.argv.slice(2);
const { _electron } = await import(pathToFileURL(playwright));
const app = await _electron.launch({
  executablePath: join(install, 'Callflow Studio.exe'),
  cwd: install,
  args: ['--data-dir', join(scratch, 'project')],
  timeout: 60_000,
});
async function checkCapture(page, path, frame, section) {
  await page.getByRole('button', { name: 'Case actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Import PCAP', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Import PCAP' });
  await dialog.getByLabel('Capture file', { exact: true }).setInputFiles(path);
  const successful = suffix => page.waitForResponse(response =>
    response.ok() && new URL(response.url()).pathname.endsWith(suffix), { timeout: 45_000 });
  let listed;
  const failed = dialog.getByRole('alert').first();
  try {
    [listed] = await Promise.all([
      Promise.race([
        successful('/messages'),
        failed.waitFor({ state: 'visible', timeout: 45_000 }).then(async () => {
          throw new Error(await failed.innerText());
        }),
      ]),
      dialog.getByRole('button', { name: 'Decode capture' }).click(),
    ]);
  } catch (error) {
    throw new Error(`Could not import ${path}: ${await dialog.innerText()}`, { cause: error });
  }
  const { messages } = await listed.json();
  assert.equal(messages.length, frame);
  const message = messages.find(row => row.frames[0] === frame);
  assert.equal(message.protocol, 'ICMP');
  assert.deepEqual(message.frames, [frame]);
  const [preview] = await Promise.all([
    successful('/preview'),
    dialog.getByRole('button', { name: 'Preview ' + message.messageName + ', frame ' + frame, exact: true }).click(),
  ]);
  const { steps } = await preview.json();
  const selected = steps.find(step => step.capture?.messageIds.includes(message.id));
  const { source, target } = selected.capture.nodeParticipants;
  assert.notEqual(source.id, target.id);
  const suffix = section ? ' (2)' : '';
  assert.equal(source.label, '192.0.2.10' + suffix);
  assert.equal(target.label, '198.51.100.20' + suffix);
  assert(!source.role && !target.role);
  if (section) {
    assert.equal(String(selected.capture.packetLocations[0].sectionNumber), section);
  }
  await dialog.getByRole('button', { name: 'Select message', exact: true }).click();
  await dialog.getByRole('button', { name: 'Create new draft', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

try {
  const page = await app.firstWindow({ timeout: 45_000 });
  await checkCapture(page, capture, 1);
  await checkCapture(page, multiSection, 2, '2');
  console.log('The installed app decoded classic PCAP and two-section PCAPNG, preserving both endpoints and the second global frame number.');
} finally {
  await app.close();
}

