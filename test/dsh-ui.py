import json
import os
import socket
import subprocess
import sys
from pathlib import Path
from urllib.request import Request, urlopen
from playwright.sync_api import sync_playwright, expect

child = None
if "--external-server" not in sys.argv:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    environment = dict(os.environ, DSH_UI_PORT=str(port))
    child = subprocess.Popen(["node", "test/dsh-ui-server.mjs"], cwd=Path(__file__).resolve().parent.parent,
                             env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8",
                             creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    ready = child.stdout.readline().strip()
    if ready != "Isolated UI fixture ready":
        child.kill()
        raise RuntimeError("Isolated fixture did not start: " + ready)
else:
    port = int(os.environ.get("DSH_UI_PORT", "48763"))
origin = "http://127.0.0.1:" + str(port)
output = Path(__file__).resolve().parent.parent / "test-output"
output.mkdir(exist_ok=True)
def control(action):
    with urlopen(Request(origin + "/fixture-control", data=json.dumps({"action": action}).encode(), headers={"Content-Type": "application/json"})) as response:
        return json.load(response)
def observe():
    with urlopen(origin + "/fixture-observe") as response:
        return json.load(response)

errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", headless=True)
    context = browser.new_context(viewport={"width": 1360, "height": 980})
    context.add_init_script("""
      localStorage.setItem('quick-guide-dismissed', '1');
      window.codexManager = {
        request: async (route, input) => {
          const r = await fetch('/fixture-ipc', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({route,input})});
          return r.json();
        },
        onUsageRefreshed() {},
        onTrayAction() {}
      };
    """)
    page = context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda message: errors.append("console: " + message.text) if message.type == "error" else None)
    try:
        page.goto(origin)
        page.wait_for_load_state("networkidle")
        expect(page.locator("#current-name")).to_have_text("Codex Fixture")
        for theme, width in [('light', 1440), ('dark', 960), ('rainbow', 768)]:
            page.set_viewport_size({"width":width,"height":920})
            page.evaluate("""theme => {
              document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
              document.documentElement.dataset.palette = theme === 'rainbow' ? 'rainbow' : '';
            }""", theme)
            page.wait_for_timeout(240)
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), theme
            expect(page.locator('.profile.active .switch-button')).to_be_disabled()
            page.screenshot(path=str(output / f"finish-{theme}.png"))
        page.set_viewport_size({"width":1360,"height":980})
        page.evaluate("() => {document.documentElement.dataset.theme = 'light'; delete document.documentElement.dataset.palette;}")
        expect(page.locator("#scene-open, #scene-strip")).to_have_count(0)
        expect(page.locator("#monitor-panel")).to_be_hidden()
        page.locator("#monitor-open").click()
        expect(page.locator("#monitor-toggle")).to_be_enabled()
        expect(page.locator("#monitor-toggle")).not_to_be_checked()
        page.locator("#monitor-open").click()
        expect(page.locator("#monitor-panel")).to_be_hidden()
        page.locator("#stats-open").click()
        page.locator("#stats-client").select_option("all")
        expect(page.locator(".history-totals")).to_contain_text("303")
        page.locator("#history-dialog").screenshot(path=str(output / "usage-overview.png"))
        page.locator("#stats-models").click()
        expect(page.locator(".stats-ranking")).to_contain_text("100.0%")
        page.locator("#stats-daily").click()
        page.locator("#stats-export").click()
        expect(page.locator("#stats-status")).to_contain_text("已导出")
        page.set_viewport_size({"width":390,"height":640})
        page.evaluate("""() => {
          const request = window.codexManager.request;
          window.codexManager.request = (op, input) => {
            if (op === 'local-history' && input.client === 'claude') return Promise.resolve({error:'fixture'});
            if (op === 'export-usage' && input.rows.length === 2) return Promise.resolve({ok:true});
            return request(op, input);
          };
        }""")
        page.locator("#history-refresh").click()
        expect(page.locator("#stats-status")).to_contain_text("统计未包含 Claude Code")
        expect(page.locator(".history-totals")).to_contain_text("202")
        page.locator("#stats-export").click()
        expect(page.locator("#stats-status")).to_contain_text("已导出每日明细 · 统计未包含 Claude Code")
        assert page.locator("#history-dialog").evaluate("el => el.scrollWidth <= el.clientWidth")
        page.keyboard.press("Escape")
        page.set_viewport_size({"width":1360,"height":980})
        page.locator("#skills-open").click()
        expect(page.locator(".skill-actions select")).to_be_visible()
        page.locator("#skills-dialog").screenshot(path=str(output / "skills-overview.png"))
        page.locator(".skill-actions select").select_option("claude")
        expect(page.locator(".skill-actions select")).to_have_value("")
        page.keyboard.press("Escape")
        expect(page.locator("body")).not_to_have_class("busy")
        page.locator("#client-dsh").click()
        expect(page.locator("body")).to_have_attribute("data-client", "dsh")
        expect(page.locator("#profiles .profile")).to_have_count(0)
        expect(page.locator(".monitor-section")).to_be_hidden()
        expect(page.locator("#use-official")).to_be_hidden()

        control("malformed")
        page.evaluate("load()")
        expect(page.locator("#conflicts")).to_contain_text("YAML")
        control("restore")
        page.evaluate("load()")
        expect(page.locator("#conflicts")).to_be_hidden()

        page.locator("#import").click()
        expect(page.locator("#profiles .profile")).to_have_count(1)
        page.locator("#add").click()
        expect(page.locator("#editor")).to_be_visible()
        expect(page.locator("#profile-form input[name=model]")).to_have_value("")
        page.locator("#catalog-open").click()
        expect(page.locator("#catalog-list button").first).to_be_visible()
        page.locator("#catalog-dialog").screenshot(path=str(output / "catalog-overview.png"))
        page.set_viewport_size({"width":390,"height":640})
        page.locator("#catalog-list strong").first.evaluate("el => el.textContent = 'model-' + 'x'.repeat(96)")
        assert page.locator("#catalog-list").evaluate("el => el.scrollWidth <= el.clientWidth")
        page.locator("#catalog-search").fill("nonexistent-model-123")
        expect(page.locator("#catalog-list")).to_contain_text("未找到")
        assert page.locator("#catalog-dialog").evaluate("el => el.scrollWidth <= el.clientWidth")
        page.set_viewport_size({"width":1360,"height":980})
        page.locator("#catalog-search").fill("gpt-5.2-pro")
        page.locator("#catalog-image").check()
        page.locator("#catalog-list button").first.click()
        expect(page.locator("#profile-form input[name=model]")).to_have_value("gpt-5.2-pro")
        expect(page.locator("#profile-options")).to_be_hidden()
        page.locator("#profile-form input[name=name]").fill("UI Fixture")
        page.locator("#profile-form input[name=url]").fill("https://editor.example/custom/v1")
        page.locator("#profile-form input[name=key]").fill("fake-ui-key")
        page.locator("#query-models").click()
        expect(page.locator("#model-notice")).to_have_text("上游返回 2 个模型")
        page.locator("#model-list").select_option("fixture-a")
        page.locator("#profile-form button[type=submit]").click()
        expect(page.locator("#editor")).to_be_hidden()
        expect(page.locator("#profiles .profile")).to_have_count(2)

        page.get_by_role("button", name="编辑 UI Fixture", exact=True).click()
        expect(page.locator("#profile-form input[name=key]")).to_have_value("fake-ui-key")
        page.locator("#profile-form input[name=name]").fill("UI Fixture Edited")
        page.locator("#profile-form button[type=submit]").click()
        expect(page.locator("#editor")).to_be_hidden()
        card = page.locator(".profile").filter(has=page.get_by_role("heading", name="UI Fixture Edited", exact=True))
        card.locator(".switch-button").click()
        expect(card).to_have_class("profile active")
        expect(page.locator("#notice")).to_contain_text("配置已写入")
        page.get_by_role("button", name="测试连接 UI Fixture Edited", exact=True).click()
        expect(card.locator(".connection-result")).to_contain_text("连接成功")

        page.locator("#restore").click()
        expect(page.locator("#current-name")).not_to_have_text("UI Fixture Edited")
        page.locator("#export-file").click()
        expect(page.locator("#transfer-dialog")).to_be_visible()
        page.locator("#transfer-all").uncheck()
        page.locator("#transfer-list label").filter(has_text="UI Fixture Edited").locator("input").check()
        page.locator("#submit-transfer").click()
        expect(page.locator("#transfer-dialog")).to_be_hidden()
        assert observe()["exportedCount"] == 1
        assert observe()["exportedKeyIncluded"] is True

        control("clear")
        page.evaluate("load()")
        expect(page.locator("#profiles .profile")).to_have_count(0)
        page.locator("#import-file").click()
        expect(page.locator("#transfer-dialog")).to_be_visible()
        expect(page.locator("#transfer-list input")).to_have_count(1)
        page.locator("#submit-transfer").click()
        expect(page.locator("#transfer-dialog")).to_be_hidden()
        expect(page.locator("#profiles .profile")).to_have_count(1)

        page.locator("#settings").click()
        expect(page.locator("#settings-dialog")).to_be_visible()
        page.locator("#settings-tab-support").click()
        page.locator("#export-diagnostics").click()
        expect(page.locator("#settings-notice")).to_contain_text("诊断信息已导出")
        assert observe()["diagnosticSecretFree"] is True
        page.locator("#cancel-settings").click()

        page.screenshot(path=str(output / "dsh-complete-full.png"), full_page=True)
        page.locator("#interface-toggle").click()
        expect(page.locator("body")).to_have_attribute("data-interface", "simple")
        expect(page.locator("#simple-client")).to_have_value("dsh")
        expect(page.locator("#simple-start")).to_be_enabled()
        page.locator("#simple-start").click()
        expect(page.locator("#simple-feedback")).to_contain_text("配置已写入")
        page.screenshot(path=str(output / "dsh-complete-simple.png"), full_page=True)

        page.locator("#simple-client").select_option("codex")
        expect(page.locator("#simple-api option[value='@official']")).to_have_text("ChatGPT 官方账号")
        page.locator("#simple-api").select_option("@official")
        page.locator("#simple-start").click()
        expect(page.locator("#current-name")).to_have_text("ChatGPT 官方账号")
        expect(page.locator("#simple-start")).to_be_enabled()
        page.locator("#interface-toggle").click()
        expect(page.locator("body")).to_have_attribute("data-interface", "full")
        expect(page.locator("#use-official")).to_be_disabled()

        # Go back to the saved API, then exercise the direct official-account button.
        page.locator(".profile .switch-button").click()
        expect(page.locator("#use-official")).to_be_enabled()
        page.locator("#use-official").click()
        expect(page.locator("#current-name")).to_have_text("ChatGPT 官方账号")
        expect(page.locator("#connection-status")).to_contain_text("官方账号")
        page.screenshot(path=str(output / "codex-official-entry.png"), full_page=True)
        page.locator("#client-claude").click()
        expect(page.locator("#profiles .profile")).to_have_count(1)
        expect(page.locator("#use-official")).to_be_hidden()
        page.locator("#client-codex").click()
        expect(page.locator("#current-name")).to_have_text("ChatGPT 官方账号")
        page.locator("#settings").click()
        page.locator("#settings-tab-support").click()
        page.locator("#tunnel-open").click()
        page.locator("#tunnel-new").click()
        for field, value in dict(name="科研模型",alias="fixture",host="192.0.2.3",port="18081",localPort="49001",model="model-1",key="fake-key").items():
            page.locator(f"#tunnel-edit [name={field}]").fill(value)
        page.locator("#tunnel-save").click()
        expect(page.locator("#tunnel-list")).to_contain_text("科研模型")
        expect(page.locator("#tunnel-list code")).to_have_text("http://127.0.0.1:49001/v1")
        page.screenshot(path=str(output / "tunnel-manager.png"))
        page.locator("#tunnel-close").click()
        page.locator("#cancel-settings").click()
        page.locator("#interface-toggle").click()
        expect(page.locator("body")).to_have_attribute("data-interface", "simple")
        page.set_viewport_size({"width":390,"height":600})
        page.screenshot(path=str(output / "scene-simple.png"))
        page.evaluate("""() => {
          const request = window.codexManager.request;
          window.codexManager.request = (route, data) => route === 'codex-status' ?
            Promise.resolve({running:true, startedAt:1}) : request(route, data);
          setRestartNeeded(true);
        }""")
        for mode in ["simple", "full"]:
            if mode == "full":
                page.set_viewport_size({"width":1360,"height":980})
            for theme in ["light", "dark", "rainbow"]:
                page.evaluate("""([mode, theme]) => {
                  document.body.dataset.interface = mode;
                  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
                  document.documentElement.dataset.palette = theme === 'rainbow' ? 'rainbow' : '';
                }""", [mode, theme])
                button = page.locator("#restart-now")
                expect(button).to_be_visible()
                for hover in [False, True]:
                    if hover:
                        button.hover(timeout=3000)
                    else:
                        page.mouse.move(1, 1)
                    page.wait_for_timeout(230)
                    styles = button.evaluate("""b => {
                      const s = getComputedStyle(b.querySelector('span')), parent = getComputedStyle(b);
                      return [s.color, parent.color, s.marginTop, parent.backgroundColor, parent.backgroundImage];
                    }""")
                    assert styles[0] == styles[1] and styles[2] == '0px', styles
                    assert (styles[0] == 'rgb(255, 255, 255)') == (theme == "light"), styles
                    if not hover and mode == "simple":
                        page.locator("#restart-reminder").screenshot(path=str(output / f"scene-restart-{theme}.png"))
        snapshot = observe()
        assert any(r["url"] == "https://editor.example/models" and r["hasFixtureKey"] for r in snapshot["modelRequests"])
        assert not any(c["client"] == "dsh" and c["route"] in ["restart-codex", "monitor", "set-global-provider", "apply-session-repair"] for c in snapshot["calls"])
        assert errors == [], errors
        print("PASS: real-page full/simple DSH flows, model query, edit, switch/undo, selective key export/import, diagnostics, official entry, client isolation; no page/console errors.")
    finally:
        browser.close()
        control("shutdown")
        if child:
            try:
                child.wait(timeout=10)
            finally:
                if child.poll() is None:
                    child.kill()
