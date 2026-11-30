import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { withApp } from './desktop-harness.mjs';
import { DEFAULT_FIXTURES } from './fake-health-backend.mjs';
import { wave } from './test-wave.mjs';

const first = 'The room was quiet.';
const second = 'We waited by the door.';
const script = first + '\n' + second;
const engine = {
  id: 'cosyvoice',
  display_name: 'CosyVoice 3',
  available: true,
  reason: '',
  supports_cloning: true,
  instruct_vocabulary: 'freeform',
  expression_caps: { emotion: 'direction', tags: [] },
};
const model = 'Fun-CosyVoice3-0.5B';
const profile = {
  id: 'director-test',
  name: 'Director test voice',
  kind: 'clone',
  ref_audio_path: 'sample.wav',
  audio_url: '/profiles/director-test/audio',
  ref_text: 'A sample.',
};

async function dragSecondLine(page, field) {
  await field.scrollIntoViewIfNeeded();
  const point = await field.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const css = getComputedStyle(el);
    return {
      x: box.left + el.clientLeft + parseFloat(css.paddingLeft) + 1,
      y: box.top + el.clientTop + parseFloat(css.paddingTop) + parseFloat(css.lineHeight) * 1.5,
      end: box.right - 12,
    };
  });
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.end, point.y, { steps: 12 });
  await page.mouse.up();
  assert.equal(
    await field.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)),
    second,
  );
  await page.mouse.click(point.x + 10, point.y, { button: 'right' });
}

for (const trigger of ['button', 'shortcut']) {
  test('director submits only the selected direction via ' + trigger, async (t) => {
    const submissions = [];
    const fixtures = {
      '/engines': {
        ...DEFAULT_FIXTURES['/engines'],
        tts: { active: engine.id, active_model: model, backends: [engine] },
      },
      '/engines/sidecar/cosyvoice/install/status': { installed: true, managed: true },
      '/profiles': [profile],
      '/profiles/director-test/audio': wave,
      '/generate': (req, body) => {
        submissions.push(
          new Response(body, {
            headers: { 'content-type': req.headers['content-type'] },
          }).formData(),
        );
        return wave;
      },
    };
    await withApp(t, { fixtures }, async ({ page }) => {
      await page.evaluate(
        ({ script, id }) => {
          localStorage.setItem(
            'voicestudio.clone.settings.v1',
            JSON.stringify({ selectedProfileId: id, text: script }),
          );
          location.hash = '#/clone';
        },
        { script, id: profile.id },
      );
      await page.reload();
      const field = page.locator('textarea[data-clone-script]');
      await field.waitFor();
      await dragSecondLine(page, field);
      await page.getByRole('menuitem', { name: 'Add performance direction' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText(second, { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Sad', exact: true }).click();
      const evidence = trigger === 'button' && process.env.VOICE_DIRECTOR_EVIDENCE_DIR;
      if (evidence) await page.screenshot({ path: join(evidence, 'selection.png') });
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      const main = page.getByRole('button', { name: /Voice Director · / });
      await main.waitFor();
      if (trigger === 'button') await main.click();
      else await field.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
      await page
        .getByText('All lines rendered. Listen before exporting.', { exact: true })
        .waitFor();
      const fields = await Promise.all(submissions);
      const mapped = fields.map((data) => ({
        text: data.get('text'),
        instruct: data.get('instruct'),
        engine: data.get('engine'),
      }));
      assert.deepEqual(mapped, [
        { text: first, instruct: null, engine: engine.id },
        { text: second, instruct: 'Speak sadly.', engine: engine.id },
      ]);
      assert.equal(await field.inputValue(), script);
      if (evidence) await page.screenshot({ path: join(evidence, 'rendered.png') });
      const toggle = page
        .getByRole('button', { name: 'Voice Director', exact: true })
        .and(page.locator('[aria-pressed]'));
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
      const ordinary = page.locator('button[aria-keyshortcuts="Control+Enter Meta+Enter"]');
      await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/generate')),
        ordinary.click(),
      ]);
      assert.equal(submissions.length, 3);
      const plain = await submissions[2];
      // Multipart normalizes line endings in an unsplit textarea to CRLF.
      assert.equal(plain.get('text'), first + '\r\n' + second);
      assert.equal(plain.get('instruct'), null);
      t.diagnostic(
        JSON.stringify({
          trigger,
          directed: mapped,
          disabled: { text: plain.get('text'), instruct: plain.get('instruct') },
        }),
      );
    });
  });
}
