"""Cuenta demo: el bootstrap y el perfil dicen que es demo (isDemo) y, sin datos guardados,
el bootstrap sirve dos portafolios de ejemplo coherentes (efectivo = aportación − compras)."""
from datetime import datetime, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded

import persistence
from conftest import FakeAuth


def _client(auth):
    app = FastAPI()
    app.state.limiter = persistence.limiter
    app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
    persistence.install_persistence(app)
    app.dependency_overrides[persistence.verify_firebase_user] = auth
    return TestClient(app)


@pytest.fixture
def demo_client():
    with _client(FakeAuth(uid="demo_seed_uid", email="demo@blackportfolio.ai", name="Demo")) as c:
        yield c


@pytest.fixture
def user_client():
    with _client(FakeAuth(uid="seed_regular_uid", email="persona@example.com", name="Persona")) as c:
        yield c


def test_bootstrap_demo_marca_isdemo_y_siembra(demo_client):
    r = demo_client.get("/api/account/bootstrap")
    assert r.status_code == 200
    j = r.json()
    assert j["user"]["isDemo"] is True
    pfs = j["portfolios"]
    assert isinstance(pfs, list) and len(pfs) == 2
    assert {p["currency"] for p in pfs} == {"MXN", "USD"}
    assert j["portfolioSource"] == "demo-seed" and j["portfolioVersion"] == 0
    for p in pfs:
        assert p["positions"] and p["transactions"]
        dep = [t for t in p["transactions"] if t["type"] == "DEPOSITO"]
        buys = [t for t in p["transactions"] if t["type"] == "COMPRA"]
        assert len(dep) == 1 and len(buys) == len(p["positions"])
        # el efectivo cuadra con lo registrado: aportación + efectos de las compras
        assert abs(dep[0]["cashApplied"] + sum(b["cashApplied"] for b in buys) - p["cashBalance"]) < 0.05
        assert p["cashBalance"] > 0
        # la más nueva primero, como las guarda la app
        dates = [t["date"] for t in p["transactions"]]
        assert dates == sorted(dates, reverse=True)


def test_seed_accion_en_dolares_dentro_del_portafolio_en_pesos_lleva_tipo_de_cambio():
    pfs = persistence.demo_seed_portfolios(datetime(2026, 11, 28, tzinfo=timezone.utc))
    mx = [p for p in pfs if p["currency"] == "MXN"][0]
    aapl = [t for t in mx["transactions"] if t.get("ticker") == "AAPL"][0]
    assert aapl["currency"] == "USD" and aapl["fxRate"] > 1
    assert abs(-aapl["cashApplied"] - aapl["net"] * aapl["fxRate"]) < 0.05


def test_usuario_normal_no_es_demo_ni_recibe_semilla(user_client):
    j = user_client.get("/api/account/bootstrap").json()
    assert j["user"]["isDemo"] is False
    assert not j["portfolios"]


def test_demo_sigue_sin_poder_escribir(demo_client):
    r = demo_client.put("/api/account/portfolios", json={"portfolios": [], "source": "campo"})
    assert r.status_code == 403
