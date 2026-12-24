"""
部署設定不得再無聲消失。

HF 在容器前面有一層轉送。uvicorn 預設只信任 127.0.0.1，所以不告訴它「前面那層是
自己人」的話，X-Forwarded-For 會被整個忽略，每個請求看起來都來自同一個內網位址。
登入失敗鎖定是以來源位址計數的，於是全站共用一個計數器：任何人登入失敗 5 次，所有人
一起有 10 分鐘不能登入（行為本身由 test_login_rate_limit.py 守著）。

這個參數原本在 backend/railway.toml，移除 Railway 時整個檔案被刪掉，接上 HF 時沒有
補回來。CI 不 build image，所以這支測試是整個 repo 裡唯一會看它一眼的東西。

HF 另外要求 README 開頭有一段啟動設定。它放在 .github/hf-header.md、部署時才接上，
漏掉的話要等推上去展示站壞了才會知道。
"""
import ipaddress
import pathlib
import re
import shutil
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[2]
DOCKERFILE = ROOT / "Dockerfile"
README = ROOT / "README.md"
HF_HEADER = ROOT / ".github" / "hf-header.md"
DEPLOY_WORKFLOW = ROOT / ".github" / "workflows" / "deploy-hf.yml"

# uvicorn 兩種寫法都吃：--forwarded-allow-ips=X 與 --forwarded-allow-ips X
_ALLOW_IPS = re.compile(r'--forwarded-allow-ips[=\s]+([^\s"]+)')

# 拿來試信任範圍的兩個位址：一個是外面的訪客，一個是平台的代理
A_PUBLIC_VISITOR = ipaddress.ip_address("203.0.113.7")  # TEST-NET-3，永遠不該算自己人
THE_PLATFORM_PROXY = ipaddress.ip_address("10.1.2.3")


def _start_command() -> str:
    for line in DOCKERFILE.read_text(encoding="utf-8").splitlines():
        if line.startswith("CMD"):
            return line
    raise AssertionError("Dockerfile 找不到 CMD；啟動方式換了寫法就要回頭確認這支測試")


def test_start_command_still_runs_uvicorn():
    """換掉 server 的話，下面那條會安靜地不再成立。

    gunicorn 同樣收 --forwarded-allow-ips，但不吃 10.0.0.0/8 這種網段寫法，
    所以字串留著、保護卻沒了，而測試不會有任何反應。
    """
    assert "uvicorn" in _start_command()


def test_start_command_trusts_the_platform_proxy_and_nobody_else():
    """驗的是這個值實際信任誰，不是它怎麼拼。

    只比對字串的話，有人為了讓別的平台能動而改成 0.0.0.0/0 會照樣綠——但那跟寫成
    * 是同一件事：所有位址都被信任時，uvicorn 取的是 X-Forwarded-For 最左邊的值，
    而最左邊是呼叫端自己塞的，鎖定會被綁在攻擊者挑的字串上。
    """
    match = _ALLOW_IPS.search(_start_command())
    assert match, (
        "Dockerfile 的啟動指令少了 --forwarded-allow-ips："
        "uvicorn 會忽略 X-Forwarded-For，登入鎖定將把所有訪客算成同一個來源"
    )

    value = match.group(1)
    assert value != "*", "不可以是 *：等於信任呼叫端自己填的來源，比不設還糟"

    networks = [
        ipaddress.ip_network(part.strip(), strict=False) for part in value.split(",")
    ]
    assert not any(A_PUBLIC_VISITOR in net for net in networks), (
        f"{value} 把公網位址也算成自己人，鎖定會被綁在呼叫端自己填的值上"
    )
    assert any(THE_PLATFORM_PROXY in net for net in networks), (
        f"{value} 沒有涵蓋平台代理所在的網段，X-Forwarded-For 會被忽略"
    )


def test_proxy_headers_not_disabled():
    """proxy_headers 預設就是開的，但明著關掉會讓上面那個設定被整個忽略。"""
    assert "--no-proxy-headers" not in _start_command()


def test_readme_on_github_opens_with_the_project_not_hf_settings():
    """GitHub 會把開頭的設定區塊畫成表格，把專案名稱和截圖擠下去。"""
    assert README.read_text(encoding="utf-8").startswith("# ")


def _prepend_step() -> str:
    """部署腳本裡接上 HF 啟動設定的那兩行。"""
    lines = [line.strip() for line in DEPLOY_WORKFLOW.read_text(encoding="utf-8").splitlines()]
    first = next((i for i, line in enumerate(lines) if line.startswith("cat .github/hf-header.md ")), None)
    assert first is not None, "部署腳本少了接上 HF 啟動設定的步驟"
    assert first + 1 < lines.index("git add ."), "要在暫存檔案之前接上，否則推上去的還是舊內容"
    return "\n".join(lines[first:first + 2])


def _run_prepend_step(workdir):
    # GitHub Actions 預設用 bash -e 跑腳本
    return subprocess.run(["bash", "-ec", _prepend_step()], cwd=workdir, capture_output=True)


def test_deploy_puts_hf_settings_back_before_staging(tmp_path):
    """實際執行部署腳本那一段，看推上 HF 的 README 長什麼樣。"""
    (tmp_path / ".github").mkdir()
    shutil.copy(HF_HEADER, tmp_path / ".github")
    shutil.copy(README, tmp_path)
    assert _run_prepend_step(tmp_path).returncode == 0

    deployed = (tmp_path / "README.md").read_text(encoding="utf-8")
    front_matter = re.match(r"---\n(.*?)\n---\n", deployed, re.S)
    assert front_matter, "HF 只認得放在 README 最開頭的設定區塊"
    port = re.search(r"PORT=(\d+)", DOCKERFILE.read_text(encoding="utf-8")).group(1)
    assert "sdk: docker" in front_matter.group(1).splitlines()
    assert f"app_port: {port}" in front_matter.group(1).splitlines()
    assert deployed.endswith(README.read_text(encoding="utf-8"))


def test_deploy_stops_when_hf_settings_are_missing(tmp_path):
    """寫成 `cat ... && mv ...` 一行的話，cat 失敗不會讓腳本停下，缺設定的內容照樣推上去。"""
    shutil.copy(README, tmp_path)
    assert _run_prepend_step(tmp_path).returncode != 0
