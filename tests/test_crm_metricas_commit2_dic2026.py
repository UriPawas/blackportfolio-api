"""Commit 2 de la auditoría de dic-2026: métricas del CRM (conversión, demo, cohortes, margen y ahorro de IA).

Llama directo a admin_metrics/admin_billing contra el SQLite limpio de cada prueba (conftest.fresh_db).
"""
from datetime import timedelta

import pytest

import admin_billing
import admin_metrics
import admin_models
import persistence

NOW = lambda: persistence.utc_now()  # noqa: E731


def db():
    persistence.get_engine()
    return persistence._session_factory()


def user(s, uid, *, role="user", demo=False, plan="Explorer", created_days_ago=30, created_at=None):
    s.add(persistence.AppUser(firebase_uid=uid, email=f"{uid}@example.com", display_name=uid, email_verified=True, role=role,
                              plan=plan, is_demo=demo, created_at=created_at or (NOW() - timedelta(days=created_days_ago)),
                              last_seen_at=NOW(), profile_data={}))


def sub(s, sid, uid, cents, *, plan="Investor", cycle="monthly"):
    s.add(admin_models.BillingSubscription(stripe_subscription_id=sid, firebase_uid=uid, status="active", plan=plan,
                                           billing_cycle=cycle, gross_mrr_cents=cents, net_mrr_cents=cents, updated_at=NOW()))


# ── conversión ─────────────────────────────────────────────────────────────────

def test_conversion_excluye_al_admin_que_paga_su_propia_cuenta():
    with db() as s:
        user(s, "adm", role="admin"); user(s, "u1"); user(s, "u2")
        sub(s, "sub_adm", "adm", 1900); sub(s, "sub_u1", "u1", 1900)
        s.commit()
        ov = admin_metrics.overview(s)
    assert ov["revenue"]["payingCustomers"] == 2                  # el MRR sí cuenta al admin
    assert ov["revenue"]["payingNonAdmin"] == 1
    assert ov["revenue"]["conversionFreeToPaidPct"] == 50.0       # 1 de 2 cuentas no admin (antes 2/2 = 100 %)


def test_conversion_sin_cuentas_no_admin_es_none_no_cero():
    with db() as s:
        user(s, "adm", role="admin")
        s.commit()
        assert admin_metrics.overview(s)["revenue"]["conversionFreeToPaidPct"] is None


# ── la demo fuera de todas las series ──────────────────────────────────────────

def test_waterfall_series_excluye_la_demo():
    with db() as s:
        user(s, "real"); user(s, "demo", demo=True)
        for uid, d in (("real", 1900), ("demo", 5900)):
            s.add(admin_models.MrrMovement(firebase_uid=uid, kind="new", delta_mrr_cents=d, occurred_at=NOW() - timedelta(days=1)))
        s.commit()
        serie = admin_billing.waterfall_series(s, NOW() - timedelta(days=30))
    assert sum(b["new"] for b in serie) == 1900


def test_embudo_y_funciones_excluyen_la_demo():
    hoy, ayer = NOW().strftime("%Y-%m-%d"), (NOW() - timedelta(days=1)).strftime("%Y-%m-%d")
    with db() as s:
        user(s, "real"); user(s, "demo", demo=True)
        for uid in ("real", "demo"):
            for d in (hoy, ayer):
                s.add(admin_models.UserDailyActivity(firebase_uid=uid, activity_date=d, events_count=1))
            s.add(persistence.AnalyticsEvent(firebase_uid=uid, event="route_view", props={"route": "tracker"}, created_at=NOW()))
        s.commit()
        pasos = {p["label"]: p["count"] for p in admin_metrics.funnel(s)["steps"]}
        f = admin_metrics.features(s, 30)
    assert pasos["Volvieron (2+ días)"] == 1                     # antes 2: la demo «volvía»
    assert f["routes"] == [{"route": "tracker", "views": 1}]
    assert {d["day"]: d["users"] for d in f["dauSeries"]} == {ayer: 1, hoy: 1}


# ── cohortes ───────────────────────────────────────────────────────────────────

def test_cohortes_sin_telemetria_no_inventan_cero():
    with db() as s:
        user(s, "a", created_days_ago=5)
        s.commit()
        c = admin_metrics.cohorts(s)
    assert c["telemetryStartsOn"] is None and c["weekly"] == []
    assert c["d1Pct"] is None and c["d7Pct"] is None and c["d30Pct"] is None


def test_d1_solo_cuenta_dias_utc_cerrados():
    """Alta ayer: su D1 es HOY, que no ha terminado. Antes contaba como elegible y bajaba la retención."""
    hoy = NOW().strftime("%Y-%m-%d")
    with db() as s:
        user(s, "nuevo", created_at=NOW() - timedelta(days=1))
        user(s, "viejo", created_days_ago=3)
        s.add(admin_models.UserDailyActivity(firebase_uid="viejo", activity_date=(NOW() - timedelta(days=2)).strftime("%Y-%m-%d"), events_count=1))
        s.add(admin_models.UserDailyActivity(firebase_uid="viejo", activity_date=hoy, events_count=1))
        s.commit()
        c = admin_metrics.cohorts(s)
    assert c["eligible"]["d1"] == 1 and c["d1Pct"] == 100.0       # solo «viejo» (su D1 fue anteayer+1 = ayer, cerrado)


def test_la_cohorte_mas_vieja_arranca_en_lunes_completa():
    now = NOW()
    s0 = (now - timedelta(weeks=12)).replace(hour=0, minute=0, second=0, microsecond=0)
    lunes = s0 - timedelta(days=s0.weekday())
    with db() as s:
        user(s, "x", created_at=lunes + timedelta(hours=1))
        s.add(admin_models.UserDailyActivity(firebase_uid="x", activity_date=lunes.strftime("%Y-%m-%d"), events_count=1))
        s.commit()
        c = admin_metrics.cohorts(s)
    assert [w["cohort"] for w in c["weekly"]] == [lunes.strftime("%Y-%m-%d")]


# ── margen y ahorro de IA ──────────────────────────────────────────────────────

def test_margen_normaliza_el_plan_del_evento_y_la_cuota_fija_del_anual_es_mensual():
    with db() as s:
        user(s, "wd", plan="Wealth Desk")
        sub(s, "sub_wd", "wd", 4700, plan="Wealth Desk", cycle="yearly")
        s.add(admin_models.AiUsageEvent(firebase_uid="wd", plan="Institutional Desk", endpoint="chat", cost_usd=1.0,
                                        created_at=NOW()))
        s.commit()
        m = admin_metrics.ai_margin(s, NOW())
    assert set(m["byPlan"]) == {"Wealth Desk"}                    # antes: una fila «Institutional Desk» sin MRR
    wd = m["byPlan"]["Wealth Desk"]
    assert wd["aiCostUsd"] == 1.0
    esperado = 47.0 * admin_billing.STRIPE_FEE_PCT / 100.0 + admin_billing.STRIPE_FEE_FIXED_CENTS / 12.0 / 100.0
    assert wd["stripeFeesUsd"] == pytest.approx(round(esperado, 2))   # 0.30/12 = 0.025 USD/mes (antes 0.30)


def test_usuario_anual_no_cae_en_margen_negativo_por_la_cuota_fija():
    with db() as s:
        user(s, "anual", plan="Investor")
        sub(s, "sub_an", "anual", 30, cycle="yearly")             # 0.30 USD/mes de neto
        s.add(admin_models.AiUsageEvent(firebase_uid="anual", plan="Investor", endpoint="chat", cost_usd=0.2, created_at=NOW()))
        s.commit()
        out = admin_metrics.negative_margin_users(s, NOW())
    assert out == []                                              # 0.30 − 0.0087 − 0.025 − 0.2 > 0 (antes −0.21 con 0.30 fijos)


def test_ahorro_de_cache_por_modelo():
    with db() as s:
        for model, cost, hit in (("barato", 0.01, False), ("caro", 1.0, False), ("barato", 0.0, True), ("barato", 0.0, True),
                                 ("barato", 0.0, True), ("sin_llamadas", 0.0, True)):
            s.add(admin_models.AiUsageEvent(firebase_uid="u", plan="Investor", endpoint="chat", model_used=model, cost_usd=cost,
                                            cache_hit=hit, created_at=NOW()))
        s.commit()
        r = admin_billing.ai_hits_saved_usd(s, NOW() - timedelta(days=30))
    assert r["cacheHits"] == 4
    assert r["byModel"]["barato"]["estimatedSavedUsd"] == pytest.approx(0.03)
    assert r["byModel"]["sin_llamadas"]["estimatedSavedUsd"] == pytest.approx(0.505)   # sin llamadas reales: promedio global
    assert r["estimatedSavedUsd"] == pytest.approx(0.535)                               # antes 4 × 0.505 = 2.02
