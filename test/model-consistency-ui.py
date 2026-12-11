"""Browser regression for persistent conversations, strict evidence and cancellation."""
import argparse
import json
from pathlib import Path
import subprocess
import time
from urllib.request import urlopen
import uuid

from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument('--project', type=Path, default=Path(__file__).resolve().parents[1])
parser.add_argument('--artifacts', type=Path)
args = parser.parse_args()
project = args.project.resolve()
run = (args.artifacts or project / '.test-artifacts' / 'runs' / f'consistency-{uuid.uuid4().hex}').resolve()
run.mkdir(parents=True, exist_ok=False)
(run / '.test-run-marker').write_text(run.name)
errors = []
passed = 0

with (run / 'fixture.log').open('w', encoding='utf-8') as log:
    server = subprocess.Popen(['node', str(Path(__file__).with_name('model-consistency-fixture.mjs')),
                               str(project), str(run)], stdout=subprocess.PIPE, stderr=log, text=True)
    try:
        url = server.stdout.readline().strip()
        assert url.startswith('http://127.0.0.1:'), f'Fixture failed; see {run / "fixture.log"}'

        def stats():
            with urlopen(url + '/__fixture', timeout=5) as response:
                return json.load(response)

        def wait_stats(predicate):
            deadline = time.monotonic() + 6
            while time.monotonic() < deadline:
                value = stats()
                if predicate(value):
                    return value
                time.sleep(0.05)
            raise AssertionError(f'Fixture state did not settle: {stats()}')

        secondary_id = stats()['secondaryId']

        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                page = browser.new_page(viewport={'width': 1440, 'height': 1000}, has_touch=True)
                page.set_default_timeout(7000)
                page.on('pageerror', lambda error: errors.append(str(error)))
                requests = []
                page.on('request', lambda request: requests.append(request) if '/api/bots/' in request.url else None)
                page.clock.install()
                toggle = page.get_by_role('switch', name='模型一致性请求')

                def load():
                    page.goto(url)
                    page.wait_for_load_state('networkidle')
                    expect(toggle).to_be_enabled()
                    expect(page.locator('#send-test')).to_be_enabled()

                def send(message):
                    page.locator('#test-input').fill(message)
                    page.locator('#send-test').click()

                def conversation_id(bot_id='default'):
                    return page.evaluate('(id) => localStorage.getItem(`dot2api:conversation:${id}`)', bot_id)

                def creations():
                    return [request for request in requests if request.method == 'POST' and request.url.endswith('/conversations')]

                def toggle_persistence():
                    load()
                    expect(toggle).to_have_attribute('aria-checked', 'true')
                    toggle.focus()
                    expect(toggle).to_have_css('outline-style', 'solid')
                    page.screenshot(path=str(run / 'desktop-on.png'), full_page=True)
                    toggle.press('Space')
                    expect(toggle).to_have_attribute('aria-checked', 'false')
                    page.reload()
                    expect(toggle).to_have_attribute('aria-checked', 'false')
                    expect(page.locator('#consistency-policy')).to_contain_text('已关闭')
                    assert stats()['calls'] == 0, 'Changing settings must not generate'
                    assert not creations(), 'Loading the page or changing settings must not create a conversation'
                    toggle.press('Enter')
                    expect(toggle).to_have_attribute('aria-checked', 'true')

                def failed_save():
                    page.route('**/api/settings', lambda route: route.fulfill(status=503, json={'error': {'message': 'Fixture save failed'}}))
                    toggle.click()
                    expect(page.locator('.toast[data-tone="error"]')).to_contain_text('Fixture save failed')
                    expect(toggle).to_be_enabled()
                    expect(toggle).to_have_attribute('aria-checked', 'true')
                    page.unroute('**/api/settings')

                def continuation_and_bot_switch():
                    send('match-now')
                    expect(page.locator('#test-response')).to_have_text('VERIFIED-OUTPUT')
                    original = conversation_id()
                    assert original, 'First generation must persist a conversation ID before sending'
                    assert len(creations()) == 1
                    assert creations()[0].post_data_json == {}
                    assert creations()[0].headers.get('x-csrf-token')
                    expect(page.locator('#conversation-binding')).to_contain_text(original)
                    page.reload()
                    expect(page.locator('#conversation-binding')).to_contain_text(original)
                    expect(page.locator('#send-test')).to_be_enabled()
                    assert any(request.method == 'GET' and request.url.endswith('/conversations/' + original)
                               and request.headers.get('x-csrf-token') for request in requests)
                    send('match-now continued')
                    expect(page.locator('#test-output')).to_have_attribute('data-state', 'success')
                    page.get_by_role('button', name='Secondary fixture，已启用', exact=True).click()
                    assert not conversation_id(secondary_id)
                    assert len(creations()) == 1, 'Switching Bot must not create a conversation'
                    before = stats()['calls']
                    send('cancel-in-flight secondary first')
                    wait_stats(lambda value: value['calls'] > before and value['active'] == 1)
                    secondary = conversation_id(secondary_id)
                    assert secondary and secondary != original
                    page.locator('#cancel-test').click()
                    expect(page.locator('#test-result-status')).to_have_text('请求已取消')
                    wait_stats(lambda value: value['active'] == 0)
                    send('match-now secondary')
                    expect(page.locator('#test-output')).to_have_attribute('data-state', 'success')
                    assert conversation_id(secondary_id) == secondary
                    page.get_by_role('button', name='Consistency fixture，已启用，默认 Bot', exact=True).click()
                    expect(page.locator('#conversation-binding')).to_contain_text(original)
                    send('match-now after switch')
                    expect(page.locator('#test-output')).to_have_attribute('data-state', 'success')
                    assert conversation_id() == original and len(creations()) == 2
                    for request in requests:
                        if request.method == 'POST' and request.url.endswith('/test'):
                            bot_id = request.url.split('/api/bots/')[1].split('/')[0]
                            assert request.headers.get('x-dot2api-conversation') == (original if bot_id == 'default' else secondary)
                            assert set(request.post_data_json) == {'input'}, 'Continuation must send only the new input'

                def default_edits_preserve_binding():
                    original = conversation_id()
                    page.locator('#bot-model').fill('gpt-other-model')
                    page.locator('#bot-effort').select_option('low')
                    page.locator('#save-bot').click()
                    expect(page.locator('#send-test')).to_be_enabled()
                    expect(page.locator('#conversation-binding')).to_contain_text('gpt-test-model')
                    expect(page.locator('#conversation-binding')).to_contain_text('high')
                    send('match-now changed-defaults')
                    expect(page.locator('#test-result-status')).to_have_text('响应成功 · 模型与思考强度已证实')
                    expect(page.locator('#test-audit')).to_contain_text('gpt-test-model')
                    assert conversation_id() == original and len(creations()) == 2
                    page.screenshot(path=str(run / 'desktop-bound.png'), full_page=True)

                def failed_restore_preserves_binding():
                    original, created = conversation_id(), len(creations())
                    for status in [503, 404]:
                        page.route('**/api/bots/default/conversations/*', lambda route: route.fulfill(
                            status=status, json={'error': {'message': 'Fixture conversation load failed'}}))
                        page.reload()
                        expect(page.locator('#conversation-binding')).to_contain_text('Fixture conversation load failed')
                        expect(page.locator('#conversation-binding')).to_contain_text(original)
                        expect(page.locator('#send-test')).to_be_disabled()
                        assert conversation_id() == original and len(creations()) == created
                        page.unroute('**/api/bots/default/conversations/*')
                    page.reload()
                    expect(page.locator('#send-test')).to_be_enabled()
                    expect(page.locator('#conversation-binding')).to_contain_text(original)

                def model_only_evidence_is_rejected():
                    def without_effort(route):
                        response = route.fetch()
                        result = response.json()
                        result['audit']['effortVerified'] = False
                        result['audit']['observedEffort'] = ''
                        route.fulfill(response=response, json=result)
                    page.route('**/api/bots/default/test', without_effort)
                    send('match-now model-only')
                    expect(page.locator('#test-result-status')).to_have_text('核验未放行')
                    expect(page.locator('#test-output')).to_have_attribute('data-state', 'error')
                    page.unroute('**/api/bots/default/test')

                def retries_until_pass():
                    send('retry-five')
                    expect(page.locator('#test-response')).to_contain_text('持续重试')
                    expect(page.locator('#cancel-test')).to_be_visible()
                    expect(toggle).to_be_enabled()
                    expect(page.locator('#test-result-status')).to_have_text('响应成功 · 模型与思考强度已证实', timeout=10000)
                    expect(page.locator('#test-response')).to_have_text('VERIFIED-OUTPUT')
                    expect(page.locator('#test-audit')).to_contain_text('已放行 / 5')
                    expect(page.locator('#cancel-test')).to_be_hidden()

                def long_wait_and_cancel():
                    original, created = conversation_id(), len(creations())
                    before = stats()['calls']
                    send('cancel-in-flight')
                    wait_stats(lambda value: value['calls'] > before and value['active'] == 1)
                    page.clock.fast_forward(600000)
                    expect(page.locator('#cancel-test')).to_be_visible()
                    expect(page.locator('#test-output')).to_have_attribute('data-state', 'pending')
                    page.locator('#cancel-test').focus()
                    page.keyboard.press('Tab')
                    page.keyboard.press('Shift+Tab')
                    expect(page.locator('#cancel-test')).to_be_focused()
                    expect(page.locator('#cancel-test')).to_have_css('outline-style', 'solid')
                    page.locator('#cancel-test').press('Enter')
                    expect(page.locator('#test-result-status')).to_have_text('请求已取消')
                    wait_stats(lambda value: value['active'] == 0)
                    send('match-now')
                    expect(page.locator('#test-result-status')).to_have_text('响应成功 · 模型与思考强度已证实')
                    assert conversation_id() == original and len(creations()) == created

                def disable_pending():
                    before = stats()['calls']
                    send('toggle-pending')
                    wait_stats(lambda value: value['calls'] >= before + 2)
                    toggle.click()
                    expect(toggle).to_have_attribute('aria-checked', 'false')
                    expect(page.locator('#test-result-status')).to_have_text('响应完成 · 模型核验已关闭')
                    expect(page.locator('#test-response')).to_have_text('UNVERIFIED-OUTPUT')
                    expect(page.locator('#test-output')).to_have_attribute('data-state', 'warning')
                    before = stats()['calls']
                    send('disabled-single')
                    expect(page.locator('#test-result-status')).to_have_text('响应完成 · 模型核验已关闭')
                    assert stats()['calls'] == before + 1
                    page.screenshot(path=str(run / 'desktop-off.png'), full_page=True)

                def mobile_layout():
                    page.set_viewport_size({'width': 375, 'height': 812})
                    load()
                    expect(toggle).to_have_attribute('aria-checked', 'false')
                    toggle.tap()
                    expect(toggle).to_have_attribute('aria-checked', 'true')
                    send('mobile-pending')
                    expect(page.locator('#cancel-test')).to_be_visible()
                    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'Mobile horizontal overflow'
                    assert page.locator('#consistency-control').evaluate('''node => {
                        const label = node.querySelector('div').getBoundingClientRect();
                        const button = node.querySelector('button').getBoundingClientRect();
                        const box = node.getBoundingClientRect();
                        return label.right <= button.left && button.right <= box.right && button.width >= 44;
                    }'''), 'Switch label or button overlaps'
                    page.screenshot(path=str(run / 'mobile-pending.png'), full_page=True)
                    page.locator('#cancel-test').tap()
                    expect(page.locator('#test-result-status')).to_have_text('请求已取消')
                    wait_stats(lambda value: value['active'] == 0)

                for name, check in [
                    ('switch keyboard and persistence', toggle_persistence),
                    ('failed save preserves setting', failed_save),
                    ('reload and Bot switching continue the same stored conversation', continuation_and_bot_switch),
                    ('Bot default edits preserve the saved model and effort binding', default_edits_preserve_binding),
                    ('failed or unknown conversation restore never replaces the binding', failed_restore_preserves_binding),
                    ('model-only evidence is not marked successful', model_only_evidence_is_rejected),
                    ('fifth attempt passes without leaking rejected content', retries_until_pass),
                    ('ten minute browser wait and explicit cancellation', long_wait_and_cancel),
                    ('disable while pending and one-shot output', disable_pending),
                    ('mobile touch and pending layout', mobile_layout),
                ]:
                    check()
                    passed += 1
                    print(f'PASS {name}', flush=True)
                assert not errors, f'Browser errors: {errors}'
                print(f'RESULT: {passed} passed; 0 failed; browser errors=0', flush=True)
            finally:
                browser.close()
    finally:
        server.terminate()
        server.wait(timeout=10)
