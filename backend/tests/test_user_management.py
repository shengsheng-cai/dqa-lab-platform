"""
管理者不能把自己鎖在外面，人員的姓名與角色也不能空白。

停用自己、改掉自己的角色，都會立刻失去管理權限，而能登入的管理者通常只有一位，
沒有別人可以從畫面上救回來。刪除自己、停用自己、改自己的角色三條路都要擋。
"""
import pytest

import app.auth as auth_module
from app.models import AuditLog, User

ME = 1
OTHER = 2


@pytest.fixture()
def admin_client(api_client):
    with api_client(auth_module, auth_module.router, user_id=ME, username="admin") as (client, Session):
        with Session() as db:
            db.add(User(id=OTHER, username="other", display_name="別人", hashed_password="x", role="admin"))
            db.commit()
        yield client, Session


def _user(Session, user_id):
    with Session() as db:
        user = db.get(User, user_id)
        return user.display_name, user.role, user.is_active


@pytest.mark.parametrize(
    ("body", "reason"),
    [
        pytest.param({"is_active": False}, "無法停用自己的帳號", id="deactivate"),
        # 照輸入框的提示填「管理者」也會失去權限：程式只認得 admin
        pytest.param({"role": "管理者"}, "無法變更自己的角色", id="change-role"),
        pytest.param({"display_name": "新名字", "role": "工程師"}, "無法變更自己的角色", id="rename-and-change-role"),
    ],
)
def test_admin_cannot_lock_themselves_out(admin_client, body, reason):
    client, Session = admin_client
    before = _user(Session, ME)

    resp = client.patch(f"/api/auth/users/{ME}", json=body)

    assert resp.status_code == 400
    assert resp.json() == {"detail": reason}
    # 整筆都不存，連同一次送出的姓名也不能改掉，也不能留下「已更新」的稽核紀錄
    assert _user(Session, ME) == before
    with Session() as db:
        assert db.query(AuditLog).count() == 0


def test_admin_cannot_delete_themselves(admin_client):
    client, Session = admin_client

    resp = client.delete(f"/api/auth/users/{ME}")

    assert resp.status_code == 400
    assert resp.json() == {"detail": "無法刪除自己的帳號"}
    assert _user(Session, ME)[2] is True


def test_admin_can_still_rename_themselves(admin_client):
    """編輯視窗每次都會連角色一起送，角色沒變就不能擋。"""
    client, Session = admin_client

    resp = client.patch(f"/api/auth/users/{ME}", json={"display_name": "新名字", "role": "admin"})

    assert resp.status_code == 200
    assert _user(Session, ME) == ("新名字", "admin", True)


def test_admin_can_still_deactivate_and_change_role_of_others(admin_client):
    client, Session = admin_client

    resp = client.patch(f"/api/auth/users/{OTHER}", json={"role": "工程師", "is_active": False})

    assert resp.status_code == 200
    assert _user(Session, OTHER) == ("別人", "工程師", False)


@pytest.mark.parametrize("blank", ["", "   ", "\u3000"])
@pytest.mark.parametrize(("field", "label"), [("display_name", "姓名"), ("role", "角色")])
def test_blank_name_or_role_is_rejected(admin_client, field, label, blank):
    """姓名或角色空白，新增與編輯都要擋下，不留資料也不留稽核紀錄。"""
    client, Session = admin_client
    before = _user(Session, OTHER)
    body = {"display_name": "新人", "role": "工程師", field: blank}

    created = client.post("/api/auth/users", json=body)
    updated = client.patch(f"/api/auth/users/{OTHER}", json=body)

    for resp in (created, updated):
        assert resp.status_code == 400
        assert resp.json() == {"detail": f"{label}不能為空"}
    assert _user(Session, OTHER) == before
    with Session() as db:
        assert db.query(User).count() == 2
        assert db.query(AuditLog).count() == 0


def test_named_user_can_be_created(admin_client):
    client, Session = admin_client

    resp = client.post("/api/auth/users", json={"display_name": "新人", "role": "工程師"})

    assert resp.status_code == 201
    assert _user(Session, resp.json()["id"]) == ("新人", "工程師", True)
