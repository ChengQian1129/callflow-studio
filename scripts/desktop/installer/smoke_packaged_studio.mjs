import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [playwright, install, capture, multiSection, http2, scratch] = process.argv.slice(2);
const { _electron } = await import(pathToFileURL(playwright));
const app = await _electron.launch({
  executablePath: join(install, 'Callflow Studio.exe'),
  cwd: install,
  args: ['--data-dir', join(scratch, 'project')],
  timeout: 60_000,
});
async function checkCapture(page, path, { frame, section, protocol = 'ICMP' }) {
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
  assert.equal(message.protocol, protocol);
  assert.deepEqual(message.frames, [frame]);
  const [preview] = await Promise.all([
    successful('/preview'),
    dialog.getByRole('button', { name: 'Preview ' + message.messageName + ', frame ' + frame, exact: true }).click(),
  ]);
  const { steps } = await preview.json();
  const selected = steps.find(step => step.capture?.messageIds.includes(message.id));
  const { source, target } = selected.capture.nodeParticipants;
  assert.notEqual(source.id, target.id);
  assert(!source.role && !target.role);
  const suffix = section ? ' (2)' : '';
  if (protocol === 'HTTP2') {
    const flow = dialog.locator('.callflow-preview');
    await flow.locator(`[data-preview-step-id="${selected.id}"]`).getByRole('button').first().click();
    const details = flow.locator('.capture-parameters');
    for (const [node, label, portField] of [
      [source, '192.0.2.10:45670', /Source port/i],
      [target, '198.51.100.20:7777', /Destination port/i],
    ]) {
      const socket = node.observedSocket;
      assert.equal(socket.label, label);
      assert.equal(socket.transport, 'TCP');
      const link = details.getByRole('button', { name: 'TCP ' + label, exact: true });
      if (!await link.isVisible()) await details.getByText('Capture source and key details', { exact: true }).click();
      await link.click();
      const field = details.locator('[data-walkthrough-field-focus]').filter({ hasText: portField });
      await field.waitFor({ timeout: 8000 });
      assert.equal(JSON.parse(await field.getAttribute('data-ie-node-path')).at(-1), socket.fieldIds[1]);
    }
  } else {
    assert.equal(source.label, '192.0.2.10' + suffix);
    assert.equal(target.label, '198.51.100.20' + suffix);
  }
  if (section) {
    assert.equal(String(selected.capture.packetLocations[0].sectionNumber), section);
  }
  await dialog.getByRole('button', { name: 'Select message', exact: true }).click();
  await dialog.getByRole('button', { name: 'Create new draft', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

try {
  const page = await app.firstWindow({ timeout: 45_000 });
  await checkCapture(page, capture, { frame: 1 });
  await checkCapture(page, multiSection, { frame: 2, section: '2' });
  await checkCapture(page, http2, { frame: 1, protocol: 'HTTP2' });
  console.log('The installed app decoded classic PCAP and two-section PCAPNG, and opened both original HTTP/2 TCP port fields.');
} finally {
  await app.close();
}

