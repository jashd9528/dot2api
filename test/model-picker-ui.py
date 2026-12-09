"""Run with Python Playwright/Chromium installed; no real Bot or upstream calls are used."""
import argparse
from pathlib import Path
import re
import subprocess
import uuid

from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument('--project', type=Path, default=Path(__file__).resolve().parents[1])
parser.add_argument('--artifacts', type=Path)
args = parser.parse_args()
project = args.project.resolve()
run = (args.artifacts or project / '.test-artifacts' / 'runs' / f'model-picker-{uuid.uuid4().hex}').resolve()
run.mkdir(parents=True, exist_ok=False)
(run / '.test-run-marker').write_text(run.name)
errors = []
generated = []
failures = []
passed = 0

with (run / 'fixture.log').open('w', encoding='utf-8') as log:
    server = subprocess.Popen(['node', str(Path(__file__).with_name('model-picker-fixture.mjs')),
                               str(project), str(run)], stdout=subprocess.PIPE, stderr=log, text=True)
    try:
        url = server.stdout.readline().strip()
        assert url.startswith('http://127.0.0.1:'), f'Fixture failed; see {run / "fixture.log"}'
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                page = browser.new_page(viewport={'width': 1440, 'height': 1000}, has_touch=True)
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.on('dialog', lambda dialog: dialog.accept())
                page.on('request', lambda request: generated.append(request.url) if request.url.endswith('/test') else None)
                page.set_default_timeout(5000)

                def fresh():
                    page.goto(url)
                    expect(page.locator('#check-connection')).to_be_enabled()
                    page.locator('#check-connection').click()
                    expect(page.locator('#model-help')).to_contain_text('连接检查返回模型 8 个')
                    expect(page.locator('#load-models')).to_be_enabled()

                def repeat_fetch():
                    fresh()
                    page.locator('#load-models').click()
                    expect(page.locator('#model-help')).to_contain_text('实时模型 8 个')
                    with page.expect_response('**/api/bots/default/models') as response:
                        page.locator('#load-models').click()
                    assert response.value.json()['source'] == 'live', 'Second explicit refresh returned cache'
                    expect(page.locator('.toast[data-tone="error"]')).to_have_count(0)
                    page.locator('#check-connection').click()
                    expect(page.locator('#model-help')).to_contain_text('连接检查返回模型 8 个')
                    page.locator('#load-models').click()
                    expect(page.locator('#model-help')).to_contain_text('实时模型 8 个')

                def full_list():
                    fresh()
                    page.locator('#bot-model').click()
                    expect(page.get_by_role('option').filter(has_text=re.compile('gpt-'))).to_have_count(8)
                    expect(page.locator('#bot-model')).to_have_value('gpt-6-luna')
                    expect(page.locator('#bot-model')).to_have_attribute('aria-expanded', 'true')
                    assert page.locator('#model-options').evaluate('(list) => list.scrollWidth <= list.clientWidth'), 'List overflows horizontally'
                    expect(page.locator('#bot-model')).to_have_css('border-color', 'rgb(103, 224, 194)')
                    assert page.locator('#model-options').evaluate('''(list) => [...list.children].every(option => {
                        const id = option.firstElementChild.getBoundingClientRect();
                        const label = option.lastElementChild.getBoundingClientRect();
                        return id.bottom <= label.top && id.width > 0 && label.width > 0;
                    })'''), 'Model ID and label overlap'
                    page.screenshot(path=str(run / 'desktop.png'), full_page=True)
                    page.locator('#bot-model').press('Escape')
                    expect(page.locator('#model-options')).to_be_hidden()
                    page.locator('#model-toggle').click()
                    expect(page.locator('#model-options [role="option"]')).to_have_count(8)
                    page.locator('#model-toggle').click()
                    expect(page.locator('#model-options')).to_be_hidden()
                    page.locator('#bot-model').press('ArrowUp')
                    expect(page.locator('#bot-model')).to_have_attribute('aria-activedescendant', 'model-option-7')
                    page.locator('#bot-model').press('Escape')

                def search_and_select():
                    fresh()
                    model = page.locator('#bot-model')
                    model.fill('6.2')
                    expect(page.locator('#model-options [role="option"]')).to_have_count(2)
                    model.press('ArrowDown')
                    expect(model).to_have_attribute('aria-activedescendant', 'model-option-0')
                    model.press('ArrowDown')
                    expect(model).to_have_attribute('aria-activedescendant', 'model-option-1')
                    model.press('ArrowUp')
                    model.press('Enter')
                    expect(model).to_have_value('gpt-6.2-sol')
                    expect(page.locator('#model-options')).to_be_hidden()
                    expect(page.locator('#unsaved-chip')).to_be_visible()
                    expect(page.locator('#bot-effort')).to_have_value('high')
                    expect(page.locator('#bot-effort option[value="high"]')).to_contain_text('当前列表未支持')
                    expect(page.locator('#bot-effort option[value=""]')).to_have_text('模型默认（low）')
                    page.locator('#model-toggle').click()
                    expect(page.locator('#model-options [role="option"]')).to_have_count(8)
                    page.locator('#model-options [role="option"]').filter(has_text='gpt-6.1-terra').click()
                    expect(model).to_have_value('gpt-6.1-terra')
                    model.fill('custom-model-id')
                    expect(page.locator('#model-options')).to_contain_text('没有匹配')
                    model.press('Enter')
                    expect(model).to_have_value('custom-model-id')
                    expect(page.locator('#unsaved-chip')).to_be_visible()
                    model.press('Tab')
                    expect(page.locator('#model-options')).to_be_hidden()
                    expect(page.locator('#bot-effort')).to_be_focused()
                    model.click()
                    expect(page.locator('#model-options [role="option"]')).to_have_count(8)
                    page.locator('#bot-name').click()
                    expect(page.locator('#model-options')).to_be_hidden()

                def error_and_empty():
                    fresh()
                    pattern = '**/api/bots/default/models'
                    page.route(pattern, lambda route: route.fulfill(status=502, json={'error': {'code': 'fixture_error', 'message': 'Fixture refresh failed'}}))
                    page.locator('#load-models').click()
                    expect(page.locator('.toast[data-tone="error"]')).to_contain_text('Fixture refresh failed')
                    page.locator('#bot-model').click()
                    expect(page.locator('#model-options [role="option"]')).to_have_count(8)
                    page.locator('#bot-model').press('Escape')
                    page.unroute(pattern)
                    page.route(pattern, lambda route: route.fulfill(json={'source': 'live-cache', 'data': []}))
                    page.locator('#load-models').click()
                    expect(page.locator('#toast-stack')).to_contain_text('模型列表未标记为 live')
                    page.unroute(pattern)
                    page.route(pattern, lambda route: route.fulfill(json={'source': 'live', 'data': []}))
                    page.locator('#load-models').click()
                    expect(page.locator('#model-help')).to_contain_text('实时模型 0 个')
                    page.locator('#bot-model').click()
                    expect(page.locator('#model-options')).to_contain_text('没有匹配')
                    expect(page.locator('#bot-model')).to_have_value('gpt-6-luna')
                    page.unroute(pattern)

                def busy_picker():
                    fresh()
                    pattern = '**/api/bots/default/models'
                    pending = []
                    page.route(pattern, lambda route: pending.append(route))
                    page.locator('#load-models').click()
                    expect(page.locator('#bot-model')).to_be_disabled()
                    expect(page.locator('#model-toggle')).to_be_disabled()
                    expect(page.locator('#model-options')).to_be_hidden()
                    expect(page.locator('#load-models')).to_be_disabled()
                    page.wait_for_function('document.querySelector("#bot-form").getAttribute("aria-busy") === "true"')
                    assert len(pending) == 1
                    pending[0].fulfill(json={'source': 'live', 'data': []})
                    expect(page.locator('#model-toggle')).to_be_enabled()
                    page.unroute(pattern)

                def mobile():
                    fresh()
                    page.set_viewport_size({'width': 390, 'height': 844})
                    page.locator('#model-toggle').click()
                    options = page.locator('#model-options [role="option"]')
                    expect(options).to_have_count(8)
                    options.last.scroll_into_view_if_needed()
                    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'Horizontal overflow'
                    assert page.locator('#model-options').evaluate('(list) => list.scrollWidth <= list.clientWidth')
                    page.screenshot(path=str(run / 'mobile.png'), full_page=True)
                    options.last.tap()
                    expect(page.locator('#bot-model')).to_have_value('gpt-5.6-luna')

                for name, check in [('repeated live fetch', repeat_fetch), ('full list and toggle', full_list),
                                    ('search, keyboard, manual ID and effort', search_and_select),
                                    ('failed refresh, source guard and empty list', error_and_empty),
                                    ('loading disables picker', busy_picker), ('mobile list', mobile)]:
                    try:
                        check()
                        passed += 1
                        print(f'PASS {name}', flush=True)
                    except Exception as error:
                        failures.append(name)
                        print(f'FAIL {name}: {error}', flush=True)
                        page.screenshot(path=str(run / f'failure-{len(failures)}.png'), full_page=True)
                        page.unroute_all()
                if errors:
                    failures.append('browser errors')
                    print(f'BROWSER_ERRORS={errors}')
                if generated:
                    failures.append('unexpected generation')
                print(f'UI_CHECKS=6 PASS={passed} FAIL={len(failures)} GENERATIONS={len(generated)}')
            finally:
                browser.close()
    finally:
        server.terminate()
        server.wait(timeout=10)
raise SystemExit(1 if failures else 0)
