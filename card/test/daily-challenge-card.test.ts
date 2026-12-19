import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CARD_TYPE,
  CELEBRATION_MS,
  DailyChallengeCard,
  LONG_PRESS_MS,
  LOOKUP_RETRY_MS,
} from "../src/daily-challenge-card";
import type {
  ChallengeInfo,
  DailyChallengeCardConfig,
  HassEntity,
  HomeAssistant,
} from "../src/types";

const ENTITIES: Record<string, string> = {
  today: "number.push_ups_today",
  today_target: "sensor.push_ups_today_s_target",
  total: "sensor.push_ups_total",
  current_streak: "sensor.push_ups_current_streak",
  best_streak: "sensor.push_ups_best_streak",
  goal_reached_today: "binary_sensor.push_ups_goal_reached_today",
  add_1: "button.push_ups_add_1",
  add_10: "button.push_ups_add_10",
  add_5: "button.push_ups_add_5",
  subtract: "button.push_ups_subtract",
};

const CHALLENGE: ChallengeInfo = {
  entry_id: "push_ups",
  name: "Push-ups",
  icon: "mdi:arm-flex",
  unit: "repetitions",
  entities: ENTITIES,
};

function entity(entity_id: string, state: string): HassEntity {
  return {
    entity_id,
    state,
    attributes: entity_id.startsWith("number.")
      ? { unit_of_measurement: "repetitions" }
      : {},
  };
}

function makeStates(overrides: Record<string, string> = {}) {
  const states: Record<string, string> = {
    today: "15",
    today_target: "20",
    total: "60",
    current_streak: "3",
    best_streak: "7",
    goal_reached_today: "off",
    add_1: "unknown",
    add_5: "unknown",
    add_10: "unknown",
    subtract: "unknown",
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(states).map(([key, state]) => [
      ENTITIES[key],
      entity(ENTITIES[key], state),
    ]),
  );
}

const HISTORY = {
  days: { "2026-11-02": 20 },
  targets: { "2026-11-02": 20 },
  fulfilled: { "2026-11-02": true },
};

function mockWS(challenges: ChallengeInfo[]): HomeAssistant["callWS"] {
  return vi.fn(async (msg: { type: string }) =>
    msg.type === "daily_challenge/list" ? { challenges } : HISTORY,
  ) as unknown as HomeAssistant["callWS"];
}

function calls(hass: HomeAssistant, type: string): number {
  return vi
    .mocked(hass.callWS)
    .mock.calls.filter(([msg]) => msg.type === type).length;
}

function makeHass(
  overrides: Record<string, string> = {},
  challenges: ChallengeInfo[] = [CHALLENGE],
): HomeAssistant {
  return {
    locale: { language: "en" },
    states: makeStates(overrides),
    entities: {},
    callWS: mockWS(challenges),
    callService: vi.fn().mockResolvedValue(undefined),
  };
}

async function settle(card: DailyChallengeCard): Promise<void> {
  // Let the challenge lookup resolve and the card re-render.
  for (let i = 0; i < 3; i++) {
    await Promise.resolve();
    await card.updateComplete;
  }
}

async function createCard(
  hass: HomeAssistant = makeHass(),
  entityId = ENTITIES.today,
): Promise<DailyChallengeCard> {
  const card = document.createElement(CARD_TYPE);
  card.setConfig({ type: `custom:${CARD_TYPE}`, entity: entityId });
  card.hass = hass;
  document.body.appendChild(card);
  await settle(card);
  return card;
}

function root(card: DailyChallengeCard): ShadowRoot {
  return card.shadowRoot as ShadowRoot;
}

function text(element: Element | ShadowRoot | null | undefined): string {
  return (element?.textContent ?? "").replace(/\s+/g, " ").trim();
}

function buttons(card: DailyChallengeCard): HTMLButtonElement[] {
  return [...root(card).querySelectorAll("button")];
}

function ringOffset(card: DailyChallengeCard): number {
  return Number(
    root(card).querySelector(".progress")?.getAttribute("stroke-dashoffset"),
  );
}

const CIRCUMFERENCE = 2 * Math.PI * 52;

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("setup", () => {
  it("is registered as a custom element", () => {
    expect(customElements.get(CARD_TYPE)).toBe(DailyChallengeCard);
  });

  it("requires an entity", () => {
    const card = document.createElement(CARD_TYPE);
    expect(() =>
      card.setConfig({ type: `custom:${CARD_TYPE}`, entity: "" }),
    ).toThrow(/entity/);
  });

  it("renders nothing without hass", async () => {
    const card = document.createElement(CARD_TYPE);
    card.setConfig({ type: `custom:${CARD_TYPE}`, entity: ENTITIES.today });
    document.body.appendChild(card);
    await card.updateComplete;
    expect(text(root(card))).toBe("");
  });

  it("shows an empty card while loading", async () => {
    const hass = makeHass();
    hass.callWS = vi.fn(() => new Promise(() => {})) as HomeAssistant["callWS"];
    const card = await createCard(hass);
    expect(root(card).querySelector("ha-card")).not.toBeNull();
    expect(text(root(card))).toBe("");
  });

  it("finds the challenge from any of its entities", async () => {
    const hass = makeHass();
    const card = await createCard(hass, ENTITIES.total);
    expect(hass.callWS).toHaveBeenCalledWith({ type: "daily_challenge/list" });
    expect(text(root(card).querySelector(".name"))).toBe("Push-ups");
  });

  it("warns about unknown entities", async () => {
    const card = await createCard(makeHass(), "number.unknown");
    expect(text(root(card))).toBe("Entity not found: number.unknown");
  });

  it("warns about entities outside a challenge", async () => {
    const hass = makeHass();
    hass.states["light.kitchen"] = entity("light.kitchen", "on");
    const card = await createCard(hass, "light.kitchen");
    expect(text(root(card))).toBe(
      "light.kitchen does not belong to a Daily Challenge.",
    );
  });

  it("retries a failed lookup instead of giving up", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const hass = makeHass();
    const failing = vi
      .fn()
      .mockRejectedValue(new Error("unknown_command")) as HomeAssistant["callWS"];
    const card = await createCard({ ...hass, callWS: failing });
    // Still loading, no false "not a challenge" warning.
    expect(text(root(card))).toBe("");

    // Before the retry delay nothing happens …
    card.hass = { ...hass, callWS: failing, states: makeStates({ today: "16" }) };
    await settle(card);
    expect(failing).toHaveBeenCalledTimes(1);

    // … afterwards the next update looks the challenge up again.
    vi.setSystemTime(Date.now() + LOOKUP_RETRY_MS);
    card.hass = { ...hass, states: makeStates({ today: "16" }) };
    await settle(card);
    expect(text(root(card).querySelector(".name"))).toBe("Push-ups");
  });

  it("looks the challenge up again when the entity registry changes", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    expect(buttons(card)).toHaveLength(4);

    const withoutTen = { ...ENTITIES };
    delete withoutTen.add_10;
    const updated: HomeAssistant = {
      ...hass,
      entities: {},
      callWS: mockWS([{ ...CHALLENGE, entities: withoutTen }]),
    };
    card.hass = updated;
    await settle(card);
    expect(calls(updated, "daily_challenge/list")).toBe(1);
    expect(buttons(card).map((b) => text(b))).toEqual(["−1", "+1", "+5"]);

    // Same registry, new states: no new lookup.
    card.hass = { ...updated, states: makeStates({ today: "16" }) };
    await settle(card);
    expect(calls(updated, "daily_challenge/list")).toBe(1);
  });

  it("starts a new lookup when the entity changes", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    card.setConfig({ type: `custom:${CARD_TYPE}`, entity: ENTITIES.total });
    card.hass = { ...hass };
    await settle(card);
    expect(calls(hass, "daily_challenge/list")).toBe(2);
  });
});

describe("view", () => {
  it("shows icon, name and streaks in the header", async () => {
    const card = await createCard();
    const icon = root(card).querySelector("ha-icon") as HTMLElement & {
      icon?: string;
    };
    expect(icon.icon).toBe("mdi:arm-flex");
    expect(text(root(card).querySelector(".name"))).toBe("Push-ups");
    expect(text(root(card).querySelector(".streak"))).toBe("🔥 3 · Best 7");
  });

  it("shows today's value against the effective target", async () => {
    const card = await createCard();
    expect(text(root(card).querySelector(".value"))).toBe("15 / 20 repetitions");
    expect(ringOffset(card)).toBeCloseTo(CIRCUMFERENCE * 0.25);
    expect(root(card).querySelector(".progress.reached")).toBeNull();
  });

  it("fills the ring in the success colour once the goal is reached", async () => {
    const card = await createCard(
      makeHass({ today: "25", goal_reached_today: "on" }),
    );
    expect(ringOffset(card)).toBe(0);
    expect(root(card).querySelector(".progress.reached")).not.toBeNull();
  });

  it("shrinks long figures so they stay inside the ring", async () => {
    const number = (card: DailyChallengeCard) =>
      root(card).querySelector(".number") as HTMLElement;
    const short = await createCard(makeHass({ today: "9999" }));
    expect(number(short).getAttribute("style")).toBeNull();
    const long = await createCard(makeHass({ today: "100000" }));
    expect(text(number(long))).toBe("100,000");
    expect(number(long).style.fontSize).toBe("1.86em");
    const huge = await createCard(makeHass({ today: "1234567890" }));
    expect(number(huge).style.fontSize).toBe("1em");
  });

  it("caps the ring at a full circle", async () => {
    const card = await createCard(makeHass({ today: "30" }));
    expect(ringOffset(card)).toBe(0);
  });

  it("handles an inactive challenge", async () => {
    const card = await createCard(
      makeHass({ today_target: "unknown", goal_reached_today: "unknown" }),
    );
    expect(text(root(card).querySelector(".value"))).toBe("15 / – repetitions");
    expect(ringOffset(card)).toBeCloseTo(CIRCUMFERENCE);
    expect(buttons(card).every((button) => button.disabled)).toBe(true);
  });

  it("shows placeholders for missing states", async () => {
    const hass = makeHass();
    delete hass.states[ENTITIES.current_streak];
    delete hass.states[ENTITIES.best_streak];
    const card = await createCard(hass);
    expect(text(root(card).querySelector(".streak"))).toBe("🔥 – · Best –");
  });
});

describe("buttons", () => {
  it("shows minus and one plus button per step, sorted", async () => {
    const card = await createCard();
    expect(buttons(card).map((b) => text(b))).toEqual(["−1", "+1", "+5", "+10"]);
  });

  it("presses the matching button entity", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    buttons(card)[2].click();
    buttons(card)[0].click();
    expect(hass.callService).toHaveBeenNthCalledWith(1, "button", "press", {
      entity_id: "button.push_ups_add_5",
    });
    expect(hass.callService).toHaveBeenNthCalledWith(2, "button", "press", {
      entity_id: "button.push_ups_subtract",
    });
  });

  it("shows the message of a plain error object", async () => {
    const hass = makeHass();
    hass.callService = vi
      .fn()
      .mockRejectedValue({ code: "service_validation_error", message: "Not running" });
    const card = await createCard(hass);
    const notifications: string[] = [];
    document.body.addEventListener("hass-notification", (ev) =>
      notifications.push((ev as CustomEvent).detail.message),
    );
    buttons(card)[1].click();
    await settle(card);
    expect(notifications).toEqual(["Not running"]);
  });

  it("reports failed calls as notification", async () => {
    const hass = makeHass();
    hass.callService = vi.fn().mockRejectedValue(new Error("Date is after the end"));
    const card = await createCard(hass);
    const notifications: string[] = [];
    document.body.addEventListener("hass-notification", (ev) =>
      notifications.push((ev as CustomEvent).detail.message),
    );
    buttons(card)[1].click();
    await settle(card);
    expect(notifications).toEqual(["Date is after the end"]);
  });

  it("offers no buttons and no input when a source sets today's value", async () => {
    const card = await createCard(
      makeHass({}, [{ ...CHALLENGE, today_from_source: true }]),
    );
    expect(buttons(card)).toEqual([]);
    const value = root(card).querySelector(".value") as HTMLElement;
    expect(value.getAttribute("role")).toBeNull();
    vi.useFakeTimers();
    value.dispatchEvent(new Event("pointerdown"));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    vi.useRealTimers();
    await settle(card);
    expect(root(card).querySelector("input")).toBeNull();
    expect(card.getCardSize()).toBe(11);
  });

  it("omits the minus button without steps", async () => {
    const card = await createCard(
      makeHass({}, [{ ...CHALLENGE, entities: { today: ENTITIES.today, subtract: ENTITIES.subtract } }]),
    );
    expect(buttons(card)).toEqual([]);
  });
});

describe("undo", () => {
  type Toast = {
    message: string;
    duration?: number;
    action?: { text: string; action: () => void };
  };

  function toasts(): Toast[] {
    const list: Toast[] = [];
    document.body.addEventListener("hass-notification", (ev) =>
      list.push((ev as CustomEvent<Toast>).detail),
    );
    return list;
  }

  it("offers to undo a plus button by taking the step back", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    const shown = toasts();
    buttons(card)[2].click();
    await settle(card);
    expect(shown).toHaveLength(1);
    expect(shown[0].message).toBe("Push-ups: +5");
    expect(shown[0].action?.text).toBe("Undo");
    shown[0].action?.action();
    expect(hass.callService).toHaveBeenLastCalledWith("daily_challenge", "add", {
      config_entry_id: "push_ups",
      amount: -5,
    });
    // Undoing does not offer another undo.
    await settle(card);
    expect(shown).toHaveLength(1);
  });

  it("takes back only what fitted below the upper limit", async () => {
    const hass = makeHass({ today: "99995" });
    hass.states[ENTITIES.today].attributes.max = 100000;
    const card = await createCard(hass);
    const shown = toasts();
    buttons(card)[3].click();
    await settle(card);
    expect(shown[0].message).toBe("Push-ups: +5");
    shown[0].action?.action();
    expect(hass.callService).toHaveBeenLastCalledWith("daily_challenge", "add", {
      config_entry_id: "push_ups",
      amount: -5,
    });
  });

  it("offers no undo when the upper limit is already reached", async () => {
    const hass = makeHass({ today: "100000" });
    hass.states[ENTITIES.today].attributes.max = 100000;
    const card = await createCard(hass);
    const shown = toasts();
    buttons(card)[1].click();
    await settle(card);
    expect(shown).toEqual([]);
  });

  it("gives back only what the minus button took off", async () => {
    const hass = makeHass({ today: "0" });
    const card = await createCard(hass);
    const shown = toasts();
    buttons(card)[0].click();
    await settle(card);
    // Nothing changed at 0, so there is nothing to undo.
    expect(shown).toEqual([]);

    hass.states[ENTITIES.today] = entity(ENTITIES.today, "15");
    card.hass = { ...hass };
    await settle(card);
    buttons(card)[0].click();
    await settle(card);
    expect(shown[0].message).toBe("Push-ups: −1");
    shown[0].action?.action();
    expect(hass.callService).toHaveBeenLastCalledWith("daily_challenge", "add", {
      config_entry_id: "push_ups",
      amount: 1,
    });
  });

  it("offers to undo a typed value", async () => {
    const hass = makeHass();
    hass.locale = { language: "de" };
    const card = await createCard(hass);
    const shown = toasts();
    vi.useFakeTimers();
    root(card).querySelector(".value")?.dispatchEvent(new Event("pointerdown"));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    vi.useRealTimers();
    await settle(card);
    const field = root(card).querySelector("input") as HTMLInputElement;
    field.value = "30";
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await settle(card);
    expect(shown[0].message).toBe("Push-ups: 30");
    expect(shown[0].action?.text).toBe("Rückgängig");
    shown[0].action?.action();
    expect(hass.callService).toHaveBeenLastCalledWith("daily_challenge", "set", {
      config_entry_id: "push_ups",
      value: 15,
    });
  });

  it("offers no undo when the call failed", async () => {
    const hass = makeHass();
    hass.callService = vi.fn().mockRejectedValue(new Error("Not loaded"));
    const card = await createCard(hass);
    const shown = toasts();
    buttons(card)[1].click();
    await settle(card);
    expect(shown.map((toast) => toast.message)).toEqual(["Not loaded"]);
    expect(shown[0].action).toBeUndefined();
  });
});

describe("direct input", () => {
  function value(card: DailyChallengeCard): HTMLElement {
    return root(card).querySelector(".value") as HTMLElement;
  }

  function input(card: DailyChallengeCard): HTMLInputElement | null {
    return root(card).querySelector("input");
  }

  async function longPress(card: DailyChallengeCard): Promise<void> {
    vi.useFakeTimers();
    value(card).dispatchEvent(new Event("pointerdown"));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    value(card)?.dispatchEvent(new Event("pointerup"));
    vi.useRealTimers();
    await settle(card);
  }

  async function submit(card: DailyChallengeCard, newValue: string, key = "Enter") {
    const field = input(card) as HTMLInputElement;
    field.value = newValue;
    field.dispatchEvent(new KeyboardEvent("keydown", { key }));
    await settle(card);
  }

  it("opens an input on long press and sets the value", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    await longPress(card);
    expect(input(card)?.value).toBe("15");

    await submit(card, "30");
    expect(input(card)).toBeNull();
    expect(hass.callService).toHaveBeenCalledWith("number", "set_value", {
      entity_id: ENTITIES.today,
      value: 30,
    });
  });

  it("ignores short presses", async () => {
    const card = await createCard();
    vi.useFakeTimers();
    value(card).dispatchEvent(new Event("pointerdown"));
    vi.advanceTimersByTime(LONG_PRESS_MS / 2);
    value(card).dispatchEvent(new Event("pointerup"));
    vi.advanceTimersByTime(LONG_PRESS_MS);
    vi.useRealTimers();
    await settle(card);
    expect(input(card)).toBeNull();
  });

  it("opens with the keyboard", async () => {
    const card = await createCard();
    value(card).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await settle(card);
    expect(input(card)).not.toBeNull();
  });

  it("ignores other keys on the value", async () => {
    const card = await createCard();
    value(card).dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    await settle(card);
    expect(input(card)).toBeNull();
  });

  it("cancels with Escape", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    await longPress(card);
    await submit(card, "30", "Escape");
    expect(input(card)).toBeNull();
    expect(hass.callService).not.toHaveBeenCalled();
  });

  it("commits on blur only once", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    await longPress(card);
    const field = input(card) as HTMLInputElement;
    field.value = "21";
    field.dispatchEvent(new FocusEvent("blur"));
    field.dispatchEvent(new FocusEvent("blur"));
    await settle(card);
    expect(hass.callService).toHaveBeenCalledTimes(1);
  });

  it.each(["", "-3", "2.5", "15", "abc"])(
    "does not set invalid or unchanged value %j",
    async (newValue) => {
      const hass = makeHass();
      const card = await createCard(hass);
      await longPress(card);
      await submit(card, newValue);
      expect(hass.callService).not.toHaveBeenCalled();
    },
  );

  it("does not open while today's value is unavailable", async () => {
    const card = await createCard(makeHass({ today: "unavailable" }));
    await longPress(card);
    expect(input(card)).toBeNull();
  });
});

describe("summary", () => {
  const SUMMARY_ENTITIES = {
    ...ENTITIES,
    target_to_date: "sensor.push_ups_target_to_date",
    delta: "sensor.push_ups_ahead_behind",
    remaining: "sensor.push_ups_remaining",
    days_left: "sensor.push_ups_days_left",
    required_per_day: "sensor.push_ups_required_per_day",
  };
  const SUMMARY_CHALLENGE = { ...CHALLENGE, entities: SUMMARY_ENTITIES };

  function summaryHass(
    states: Record<string, string>,
    targetAttributes: Record<string, unknown> = { daily_target: 20, deficit: 0 },
    language = "en",
  ): HomeAssistant {
    const hass = makeHass({}, [SUMMARY_CHALLENGE]);
    hass.locale = { language };
    for (const [key, state] of Object.entries(states)) {
      const id = SUMMARY_ENTITIES[key as keyof typeof SUMMARY_ENTITIES];
      hass.states[id] = entity(id, state);
    }
    hass.states[ENTITIES.today_target].attributes = {
      ...hass.states[ENTITIES.today_target].attributes,
      ...targetAttributes,
    };
    return hass;
  }

  function summary(card: DailyChallengeCard): string {
    return text(root(card).querySelector(".summary"));
  }

  it("shows actual vs. target with the lead", async () => {
    const card = await createCard(
      summaryHass({ total: "1240", target_to_date: "1200", delta: "40" }),
    );
    expect(summary(card)).toBe("Actual 1,240 / Target 1,200 · +40");
    expect(root(card).querySelector(".delta.ahead")).not.toBeNull();
  });

  it("marks a deficit", async () => {
    const card = await createCard(
      summaryHass({ total: "60", target_to_date: "72", delta: "-12" }),
    );
    expect(summary(card)).toBe("Actual 60 / Target 72 · −12");
    expect(root(card).querySelector(".delta.behind")).not.toBeNull();
  });

  it("shows ±0 when on track", async () => {
    const card = await createCard(
      summaryHass({ total: "60", target_to_date: "60", delta: "0" }),
    );
    expect(summary(card)).toBe("Actual 60 / Target 60 · ±0");
  });

  it("speaks the user's language and formats numbers", async () => {
    const card = await createCard(
      summaryHass(
        { total: "1240", target_to_date: "1200", delta: "40", remaining: "3100" },
        { daily_target: 20, deficit: 10 },
        "de-CH",
      ),
    );
    // The Swiss group separator is an apostrophe (exact glyph depends on CLDR).
    const swiss = new Intl.NumberFormat("de-CH");
    expect(text(root(card).querySelector(".target-vs-actual"))).toBe(
      `Ist ${swiss.format(1240)} / Soll ${swiss.format(1200)} · +40`,
    );
    expect(swiss.format(1240)).toMatch(/^1['’]240$/);
    expect(text(root(card).querySelector(".remaining"))).toBe(
      `Noch ${swiss.format(3100)} bis zum Ziel`,
    );
    expect(text(root(card).querySelector(".streak"))).toBe("🔥 3 · Rekord 7");
  });

  it("shows what is left with an end date", async () => {
    const card = await createCard(
      summaryHass({
        total: "60",
        target_to_date: "60",
        delta: "0",
        remaining: "3100",
      }),
    );
    expect(text(root(card).querySelector(".remaining"))).toBe(
      "3,100 left to goal",
    );
  });

  it("shows days left and the required average with an end date", async () => {
    const card = await createCard(
      summaryHass({ remaining: "3100", days_left: "60", required_per_day: "51.7" }),
    );
    expect(text(root(card).querySelector(".remaining"))).toBe(
      "3,100 left in 60 days · Ø 51.7/day",
    );
  });

  it("names the last day", async () => {
    const card = await createCard(
      summaryHass(
        { remaining: "20", days_left: "1", required_per_day: "20.0" },
        undefined,
        "de",
      ),
    );
    expect(text(root(card).querySelector(".remaining"))).toBe(
      "Noch 20 am letzten Tag",
    );
  });

  describe("ended challenge", () => {
    const ENDED = {
      today: "unavailable",
      today_target: "unknown",
      goal_reached_today: "unknown",
      total: "1260",
      target_to_date: "1400",
      delta: "-140",
      remaining: "140",
      days_left: "0",
      required_per_day: "unknown",
      add_1: "unavailable",
      add_5: "unavailable",
      add_10: "unavailable",
      subtract: "unavailable",
    };

    it("shows the total against the end goal instead of today", async () => {
      const card = await createCard(summaryHass(ENDED));
      expect(text(root(card).querySelector(".value"))).toBe(
        "1,260 / 1,400 repetitions",
      );
      expect(ringOffset(card)).toBeCloseTo(CIRCUMFERENCE * 0.1);
      expect(summary(card)).toBe("Challenge finished · 90%");
      expect(buttons(card)).toEqual([]);
      expect(root(card).querySelector(".value")?.getAttribute("role")).toBeNull();
      // Header, ring and the summary line; no buttons.
      expect(card.getCardSize()).toBe(10);
    });

    it("rounds the share down so 100 % means the goal was reached", async () => {
      const card = await createCard(
        summaryHass({ ...ENDED, total: "1399" }, undefined, "de"),
      );
      expect(summary(card)).toBe("Challenge abgeschlossen · 99 %");
    });

    it("celebrates a reached end goal", async () => {
      const card = await createCard(
        summaryHass({ ...ENDED, total: "1500", delta: "100", remaining: "0" }),
      );
      expect(summary(card)).toBe("Challenge finished · goal reached ✓");
      expect(root(card).querySelector(".progress.reached")).not.toBeNull();
      expect(ringOffset(card)).toBeCloseTo(0);
    });

    it("does not open the input after the end", async () => {
      const card = await createCard(summaryHass(ENDED));
      vi.useFakeTimers();
      root(card).querySelector(".value")?.dispatchEvent(new Event("pointerdown"));
      vi.advanceTimersByTime(LONG_PRESS_MS);
      vi.useRealTimers();
      await settle(card);
      expect(root(card).querySelector("input")).toBeNull();
    });
  });

  it("shows the average in German with decimals", async () => {
    const card = await createCard(
      summaryHass(
        { remaining: "1380", days_left: "69", required_per_day: "20" },
        undefined,
        "de",
      ),
    );
    expect(text(root(card).querySelector(".remaining"))).toBe(
      "Noch 1.380 in 69 Tagen · Ø 20/Tag",
    );
  });

  describe("display options", () => {
    const FULL = {
      total: "60",
      target_to_date: "72",
      delta: "-12",
      remaining: "1380",
      days_left: "69",
      required_per_day: "20",
      today_target: "30",
    };
    const CATCH_UP = { daily_target: 20, deficit: 10 };

    async function cardWith(
      options: Partial<DailyChallengeCardConfig>,
    ): Promise<DailyChallengeCard> {
      const card = document.createElement(CARD_TYPE);
      card.setConfig({
        type: `custom:${CARD_TYPE}`,
        entity: ENTITIES.today,
        ...options,
      });
      card.hass = summaryHass(FULL, CATCH_UP);
      document.body.appendChild(card);
      await settle(card);
      return card;
    }

    it("shows everything by default", async () => {
      const card = await cardWith({});
      expect(summary(card)).toBe(
        "Actual 60 / Target 72 · −12 1,380 left in 69 days · Ø 20/day Today: 20 + 10 deficit",
      );
      expect(root(card).querySelector(".streak")).not.toBeNull();
      expect(buttons(card)).toHaveLength(4);
    });

    it("hides the required average only", async () => {
      const card = await cardWith({ show_required_average: false });
      expect(text(root(card).querySelector(".remaining"))).toBe(
        "1,380 left in 69 days",
      );
    });

    it("shows the required average without the remaining amount", async () => {
      const card = await cardWith({ show_remaining: false });
      expect(text(root(card).querySelector(".remaining"))).toBe("Ø 20/day");
    });

    it("hides each part", async () => {
      const card = await cardWith({
        show_streak: false,
        show_target_vs_actual: false,
        show_remaining: false,
        show_required_average: false,
        show_catch_up: false,
        show_buttons: false,
      });
      expect(root(card).querySelector(".streak")).toBeNull();
      expect(root(card).querySelector(".summary")).toBeNull();
      expect(buttons(card)).toEqual([]);
      // Name, value and ring always stay.
      expect(text(root(card).querySelector(".name"))).toBe("Push-ups");
      expect(root(card).querySelector(".ring")).not.toBeNull();
    });

    it("keeps the other lines when one is hidden", async () => {
      const card = await cardWith({
        show_target_vs_actual: false,
        show_catch_up: false,
      });
      expect(summary(card)).toBe("1,380 left in 69 days · Ø 20/day");
    });
  });

  it("omits the line without figures", async () => {
    const card = await createCard();
    expect(summary(card)).toBe("");
  });

  it("shows the target without delta when the delta is unavailable", async () => {
    const card = await createCard(
      summaryHass({ total: "60", target_to_date: "60", delta: "unavailable" }),
    );
    expect(summary(card)).toBe("Actual 60 / Target 60");
  });

  it("marks the deficit in today's target in catch-up mode", async () => {
    const card = await createCard(
      summaryHass({ today_target: "30" }, { daily_target: 20, deficit: 10 }),
    );
    expect(text(root(card).querySelector(".catch-up"))).toBe(
      "Today: 20 + 10 deficit",
    );
    expect(text(root(card).querySelector(".target"))).toBe("/ 30");
  });

  it("confirms a made-up deficit once today's goal is reached", async () => {
    const card = await createCard(
      summaryHass(
        { today: "30", today_target: "30", goal_reached_today: "on" },
        { daily_target: 20, deficit: 10 },
        "de",
      ),
    );
    expect(text(root(card).querySelector(".catch-up"))).toBe(
      "Rückstand aufgeholt ✓",
    );
  });

  it("does not mark a deficit that only is displayed", async () => {
    const card = await createCard(
      summaryHass({ today_target: "20" }, { daily_target: 20, deficit: 10 }),
    );
    expect(root(card).querySelector(".catch-up")).toBeNull();
  });
});

describe("history", () => {
  it("loads the history and reloads it when the total changes", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    expect(calls(hass, "daily_challenge/history")).toBe(1);
    expect(hass.callWS).toHaveBeenCalledWith({
      type: "daily_challenge/history",
      entry_id: "push_ups",
    });
    expect(card.history).toEqual(HISTORY);

    card.hass = { ...hass, states: makeStates({ today: "16" }) };
    await settle(card);
    expect(calls(hass, "daily_challenge/history")).toBe(1);

    card.hass = { ...hass, states: makeStates({ total: "61" }) };
    await settle(card);
    expect(calls(hass, "daily_challenge/history")).toBe(2);
  });

  it("reloads the history on a new day in Home Assistant's time zone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 23:30 in New Zealand, still the morning of the same day in Europe and UTC.
    vi.setSystemTime(new Date("2026-12-19T10:30:00Z"));
    const hass = makeHass();
    hass.config = { time_zone: "Pacific/Auckland" };
    const card = await createCard(hass);
    expect(calls(hass, "daily_challenge/history")).toBe(1);

    // 00:30 in New Zealand: a new day there, not in the browser.
    vi.setSystemTime(new Date("2026-12-19T11:30:00Z"));
    card.hass = { ...hass, states: makeStates({ current_streak: "4" }) };
    await settle(card);
    expect(calls(hass, "daily_challenge/history")).toBe(2);
    card.hass = { ...hass, states: makeStates({ current_streak: "5" }) };
    await settle(card);
    expect(calls(hass, "daily_challenge/history")).toBe(2);
  });

  it("ignores a new day of the browser that is none in Home Assistant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Around midnight in the browser's zone (whatever it is) …
    const evening = new Date(2026, 11, 19, 23, 30);
    const night = new Date(2026, 11, 20, 0, 30);
    // … but not in a zone far away from it.
    const day = (zone: string, date: Date) =>
      new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(date);
    const zone = ["UTC", "Etc/GMT-12"].find((name) => day(name, evening) === day(name, night));
    vi.setSystemTime(evening);
    const hass = makeHass();
    hass.config = { time_zone: zone };
    const card = await createCard(hass);
    vi.setSystemTime(night);
    card.hass = { ...hass, states: makeStates({ today: "16" }) };
    await settle(card);
    expect(calls(hass, "daily_challenge/history")).toBe(1);
  });

  it("keeps the last history when loading fails", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    const failing = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "daily_challenge/history") {
        throw new Error("offline");
      }
      return { challenges: [CHALLENGE] };
    }) as unknown as HomeAssistant["callWS"];
    card.hass = { ...hass, callWS: failing, states: makeStates({ total: "61" }) };
    await settle(card);
    expect(card.history).toEqual(HISTORY);
  });
});

describe("card picker", () => {
  it("registers the card with a preview", () => {
    const cards = (window as unknown as { customCards: { type: string }[] })
      .customCards;
    expect(cards.filter((card) => card.type === CARD_TYPE)).toEqual([
      expect.objectContaining({ name: "Daily Challenge", preview: true }),
    ]);
  });

  it("suggests the first challenge as stub config", () => {
    const hass = makeHass();
    hass.entities = {
      "light.kitchen": { entity_id: "light.kitchen", platform: "hue" },
      "sensor.push_ups_total": {
        entity_id: "sensor.push_ups_total",
        platform: "daily_challenge",
        translation_key: "total",
      },
      "number.push_ups_today": {
        entity_id: "number.push_ups_today",
        platform: "daily_challenge",
        translation_key: "today",
      },
    };
    expect(DailyChallengeCard.getStubConfig(hass)).toEqual({
      type: `custom:${CARD_TYPE}`,
      entity: "number.push_ups_today",
    });
    expect(DailyChallengeCard.getStubConfig(undefined).entity).toBe("");
  });

  it("provides the visual editor", () => {
    expect(DailyChallengeCard.getConfigElement().tagName.toLowerCase()).toBe(
      "daily-challenge-card-editor",
    );
  });
});

describe("review fixes", () => {
  const OTHER: ChallengeInfo = {
    entry_id: "squats",
    name: "Squats",
    icon: "mdi:human",
    unit: "reps",
    entities: { today: "number.squats_today" },
  };

  function twoChallengeHass(): HomeAssistant {
    const hass = makeHass({}, [CHALLENGE, OTHER]);
    hass.states["number.squats_today"] = entity("number.squats_today", "3");
    return hass;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it("looks up a new entity right after setConfig", async () => {
    const card = await createCard(twoChallengeHass());
    card.setConfig({ type: `custom:${CARD_TYPE}`, entity: "number.squats_today" });
    await settle(card);
    expect(text(root(card).querySelector(".name"))).toBe("Squats");
  });

  it("ignores a late answer for the previous entity", async () => {
    const hass = twoChallengeHass();
    const slow = deferred<unknown>();
    let calls = 0;
    hass.callWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type !== "daily_challenge/list") {
        return HISTORY;
      }
      calls += 1;
      return calls === 1 ? slow.promise : { challenges: [CHALLENGE, OTHER] };
    }) as unknown as HomeAssistant["callWS"];

    const card = await createCard(hass);
    card.setConfig({ type: `custom:${CARD_TYPE}`, entity: "number.squats_today" });
    await settle(card);
    expect(text(root(card).querySelector(".name"))).toBe("Squats");

    slow.resolve({ challenges: [CHALLENGE, OTHER] });
    await settle(card);
    expect(text(root(card).querySelector(".name"))).toBe("Squats");
  });

  it("keeps the newest history when answers arrive out of order", async () => {
    const hass = makeHass();
    const slow = deferred<unknown>();
    const newer = { ...HISTORY, days: { "2026-11-03": 7 } };
    let historyCalls = 0;
    hass.callWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "daily_challenge/list") {
        return { challenges: [CHALLENGE] };
      }
      historyCalls += 1;
      return historyCalls === 1 ? slow.promise : newer;
    }) as unknown as HomeAssistant["callWS"];

    const card = await createCard(hass);
    card.hass = { ...hass, states: makeStates({ total: "61" }) };
    await settle(card);
    slow.resolve(HISTORY);
    await settle(card);
    expect(card.history).toEqual(newer);
  });

  async function openInput(card: DailyChallengeCard): Promise<HTMLInputElement> {
    const value = root(card).querySelector(".value") as HTMLElement;
    value.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await settle(card);
    return root(card).querySelector("input") as HTMLInputElement;
  }

  it("closes and saves the input on a tap elsewhere", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    const input = await openInput(card);
    input.value = "30";
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await settle(card);
    expect(root(card).querySelector("input")).toBeNull();
    expect(hass.callService).toHaveBeenCalledWith("number", "set_value", {
      entity_id: ENTITIES.today,
      value: 30,
    });
  });

  it("does not close on a tap into the input", async () => {
    const card = await createCard();
    const input = await openInput(card);
    input.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
    await settle(card);
    expect(root(card).querySelector("input")).not.toBeNull();
  });

  it("keeps what is typed when today's value changes meanwhile", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    const input = await openInput(card);
    input.value = "30";
    card.hass = { ...hass, states: makeStates({ today: "16" }) };
    await settle(card);
    expect((root(card).querySelector("input") as HTMLInputElement).value).toBe("30");
  });

  it("does not send a value while today is unavailable", async () => {
    const hass = makeHass();
    const card = await createCard(hass);
    const input = await openInput(card);
    card.hass = { ...hass, states: makeStates({ today: "unavailable" }) };
    await settle(card);
    input.value = "30";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await settle(card);
    expect(hass.callService).not.toHaveBeenCalled();
  });

  it("keeps Escape inside the input", async () => {
    const card = await createCard();
    const input = await openInput(card);
    const outside = vi.fn();
    document.addEventListener("keydown", outside);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
    );
    document.removeEventListener("keydown", outside);
    expect(outside).not.toHaveBeenCalled();
  });

  it("hides buttons of disabled entities", async () => {
    const hass = makeHass();
    delete hass.states[ENTITIES.add_10];
    const card = await createCard(hass);
    expect(buttons(card).map((b) => text(b))).toEqual(["−1", "+1", "+5"]);

    const noMinus = makeHass();
    delete noMinus.states[ENTITIES.subtract];
    delete noMinus.states[ENTITIES.add_1];
    const card2 = await createCard(noMinus);
    // The minus button keeps the smallest configured step.
    expect(buttons(card2).map((b) => text(b))).toEqual(["+5", "+10"]);
  });

  it("shows a dash for unavailable streaks", async () => {
    const card = await createCard(
      makeHass({ current_streak: "unavailable", best_streak: "unknown" }),
    );
    expect(text(root(card).querySelector(".streak"))).toBe("🔥 – · Best –");
  });

  it("reports its size from the shown parts", async () => {
    const card = await createCard();
    expect(card.getCardSize()).toBe(12);
    card.setConfig({
      type: `custom:${CARD_TYPE}`,
      entity: ENTITIES.today,
      show_target_vs_actual: false,
      show_remaining: false,
      show_required_average: false,
      show_buttons: false,
      show_stats: false,
      show_heatmap: false,
    });
    expect(card.getCardSize()).toBe(5);
  });
});

describe("statistics, heatmap and day dialog", () => {
  const HEAT_HISTORY = {
    days: { "2026-11-02": 20, "2026-11-03": 5, "2026-11-04": 15 },
    targets: { "2026-11-02": 20, "2026-11-03": 20, "2026-11-04": 20 },
    fulfilled: { "2026-11-02": true, "2026-11-03": false, "2026-11-04": false },
    rescuable: ["2026-11-03"],
  };
  const EXTRA: Record<string, string> = {
    average: "sensor.push_ups_daily_average",
    best_day: "sensor.push_ups_best_day",
  };

  function heatHass(
    challenge: ChallengeInfo = CHALLENGE,
    setDay: (msg: Record<string, unknown>) => Promise<unknown> = async () => ({}),
  ): HomeAssistant {
    const hass = makeHass({}, [
      { ...challenge, entities: { ...challenge.entities, ...EXTRA } },
    ]);
    hass.states[EXTRA.average] = entity(EXTRA.average, "12.5");
    hass.states[EXTRA.best_day] = entity(EXTRA.best_day, "40");
    hass.callWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "daily_challenge/list") {
        return {
          challenges: [{ ...challenge, entities: { ...challenge.entities, ...EXTRA } }],
        };
      }
      if (msg.type === "daily_challenge/set_day") {
        return setDay(msg as Record<string, unknown>);
      }
      return HEAT_HISTORY;
    }) as unknown as HomeAssistant["callWS"];
    return hass;
  }

  async function heatCard(
    hass: HomeAssistant = heatHass(),
    config: Partial<DailyChallengeCardConfig> = {},
  ): Promise<DailyChallengeCard> {
    const card = document.createElement(CARD_TYPE);
    card.setConfig({
      type: `custom:${CARD_TYPE}`,
      entity: ENTITIES.today,
      heatmap_range: "3months",
      ...config,
    });
    card.hass = hass;
    document.body.appendChild(card);
    await settle(card);
    return card;
  }

  function cell(card: DailyChallengeCard, date: string): SVGRectElement {
    return root(card).querySelector(`rect[data-date="${date}"]`) as SVGRectElement;
  }

  function dialog(card: DailyChallengeCard): HTMLElement | null {
    return root(card).querySelector(".dialog");
  }

  async function openDay(card: DailyChallengeCard, date: string): Promise<void> {
    cell(card, date).dispatchEvent(new MouseEvent("click"));
    await settle(card);
  }

  async function typeValue(card: DailyChallengeCard, value: string, key = "Enter") {
    const input = root(card).querySelector(".day-input") as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event("input"));
    await settle(card);
    (root(card).querySelector(".day-input") as HTMLInputElement).dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true }),
    );
    await settle(card);
  }

  it("shows total, average, best day and best streak", async () => {
    const card = await heatCard();
    const stats = [...root(card).querySelectorAll(".stat")].map((item) => text(item));
    expect(stats).toEqual(["60 Total", "12.5 Ø per day", "40 Best day", "7 Best streak"]);
  });

  it("draws the days with their state", async () => {
    const card = await heatCard();
    expect(root(card).querySelectorAll("rect")).toHaveLength(12 * 7 + 3);
    expect(cell(card, "2026-11-02").getAttribute("class")).toContain("fulfilled");
    expect(cell(card, "2026-11-03").getAttribute("class")).toContain("partial rescuable");
    expect(cell(card, "2026-11-04").getAttribute("class")).toContain("last");
    expect(cell(card, "2026-11-01").getAttribute("class")).toContain("outside");
    expect(cell(card, "2026-11-03").textContent).toBe(
      "Nov 3, 2026: 5 / 20 · can still be made up today",
    );
    expect(cell(card, "2026-11-02").textContent).toBe("Nov 2, 2026: 20 / 20 ✓");
    expect(text(root(card).querySelector(".month"))).toBe("Aug");
  });

  it("hides statistics and heatmap on request", async () => {
    const card = await heatCard(heatHass(), { show_stats: false, show_heatmap: false });
    expect(root(card).querySelector(".stats")).toBeNull();
    expect(root(card).querySelector(".heatmap")).toBeNull();
  });

  it("edits a past day with undo", async () => {
    const setDay = vi.fn(async () => ({}));
    const card = await heatCard(heatHass(CHALLENGE, setDay));
    const toasts: { message: string; action?: { action: () => void } }[] = [];
    document.body.addEventListener("hass-notification", (ev) =>
      toasts.push((ev as CustomEvent).detail),
    );
    await openDay(card, "2026-11-03");
    expect(text(root(card).querySelector(".dialog-title"))).toBe("Tuesday, November 3, 2026");
    expect(text(root(card).querySelector(".dialog-info"))).toBe(
      "Target 20 · can still be made up today",
    );
    expect((root(card).querySelector(".day-input") as HTMLInputElement).value).toBe("5");

    await typeValue(card, "25");
    expect(setDay).toHaveBeenCalledWith({
      type: "daily_challenge/set_day",
      entry_id: "push_ups",
      date: "2026-11-03",
      value: 25,
    });
    expect(dialog(card)).toBeNull();
    expect(toasts[0].message).toBe("Push-ups: Nov 3, 2026: 25");
    toasts[0].action?.action();
    expect(setDay).toHaveBeenLastCalledWith(expect.objectContaining({ value: 5 }));
  });

  it("keeps the dialog open on invalid input or a rejected change", async () => {
    const setDay = vi.fn().mockRejectedValue({ message: "Date is in the future" });
    const card = await heatCard(heatHass(CHALLENGE, setDay));
    await openDay(card, "2026-11-02");
    await typeValue(card, "2.5");
    expect(text(root(card).querySelector(".dialog-error"))).toBe(
      "Enter a whole number from 0.",
    );
    expect(setDay).not.toHaveBeenCalled();
    await typeValue(card, "3");
    expect(text(root(card).querySelector(".dialog-error"))).toBe("Date is in the future");
    expect(dialog(card)).not.toBeNull();
  });

  it("closes without saving", async () => {
    const setDay = vi.fn(async () => ({}));
    const card = await heatCard(heatHass(CHALLENGE, setDay));
    await openDay(card, "2026-11-02");
    await typeValue(card, "20");
    expect(dialog(card)).toBeNull();
    await openDay(card, "2026-11-02");
    await typeValue(card, "30", "Escape");
    expect(dialog(card)).toBeNull();
    await openDay(card, "2026-11-02");
    (root(card).querySelector(".backdrop") as HTMLElement).click();
    await settle(card);
    expect(dialog(card)).toBeNull();
    await openDay(card, "2026-11-02");
    (root(card).querySelector(".cancel") as HTMLElement).click();
    await settle(card);
    expect(dialog(card)).toBeNull();
    // Days outside the challenge open nothing.
    await openDay(card, "2026-11-01");
    expect(dialog(card)).toBeNull();
    expect(setDay).not.toHaveBeenCalled();
  });

  it("shows today read-only when a source sets it", async () => {
    const card = await heatCard(heatHass({ ...CHALLENGE, today_from_source: true }));
    await openDay(card, "2026-11-04");
    const input = root(card).querySelector(".day-input") as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(root(card).querySelector(".save")).toBeNull();
    expect(text(root(card).querySelector(".dialog-note"))).toBe(
      "Today's value comes from the source sensor.",
    );
    // Earlier days can still be edited.
    (root(card).querySelector(".cancel") as HTMLElement).click();
    await settle(card);
    await openDay(card, "2026-11-03");
    expect(root(card).querySelector(".save")).not.toBeNull();
  });

  it("does not save on Enter at the cancel button", async () => {
    const setDay = vi.fn(async () => ({}));
    const card = await heatCard(heatHass(CHALLENGE, setDay));
    await openDay(card, "2026-11-02");
    const input = root(card).querySelector(".day-input") as HTMLInputElement;
    input.value = "30";
    input.dispatchEvent(new Event("input"));
    await settle(card);
    (root(card).querySelector(".cancel") as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await settle(card);
    expect(setDay).not.toHaveBeenCalled();
  });

  it("saves only once while a save is on its way", async () => {
    let finish: (value: unknown) => void = () => undefined;
    const setDay = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const card = await heatCard(heatHass(CHALLENGE, setDay));
    await openDay(card, "2026-11-02");
    await typeValue(card, "30");
    (root(card).querySelector(".day-input") as HTMLInputElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    await settle(card);
    finish({});
    await settle(card);
    expect(setDay).toHaveBeenCalledTimes(1);
    expect(dialog(card)).toBeNull();
  });

  it("reports an error that arrives after the dialog was closed", async () => {
    let fail: (reason: unknown) => void = () => undefined;
    const setDay = vi.fn(() => new Promise((_, reject) => (fail = reject)));
    const card = await heatCard(heatHass(CHALLENGE, setDay));
    const messages: string[] = [];
    document.body.addEventListener("hass-notification", (ev) =>
      messages.push((ev as CustomEvent).detail.message),
    );
    await openDay(card, "2026-11-02");
    await typeValue(card, "30");
    (root(card).querySelector(".cancel") as HTMLElement).click();
    await settle(card);
    fail({ message: "Not allowed" });
    await settle(card);
    expect(dialog(card)).toBeNull();
    expect(messages).toEqual(["Not allowed"]);
  });

  it("shows the latest value after the history reloads and undoes to it", async () => {
    const setDay = vi.fn(async () => ({}));
    const hass = heatHass(CHALLENGE, setDay);
    let history = HEAT_HISTORY;
    const callWS = hass.callWS;
    hass.callWS = vi.fn(async (msg: { type: string }) =>
      msg.type === "daily_challenge/history" ? history : callWS(msg),
    ) as unknown as HomeAssistant["callWS"];
    const card = await heatCard(hass);
    const toasts: { action?: { action: () => void } }[] = [];
    document.body.addEventListener("hass-notification", (ev) =>
      toasts.push((ev as CustomEvent).detail),
    );
    await openDay(card, "2026-11-04");
    expect((root(card).querySelector(".day-input") as HTMLInputElement).value).toBe("15");

    // Another device adds 5 while the dialog is open.
    history = { ...HEAT_HISTORY, days: { ...HEAT_HISTORY.days, "2026-11-04": 20 } };
    card.hass = {
      ...hass,
      states: { ...hass.states, [ENTITIES.total]: entity(ENTITIES.total, "65") },
    };
    await settle(card);
    expect((root(card).querySelector(".day-input") as HTMLInputElement).value).toBe("20");

    await typeValue(card, "30");
    toasts[0].action?.action();
    expect(setDay).toHaveBeenLastCalledWith(expect.objectContaining({ value: 20 }));
  });

  it("reloads the history on a new day in Home Assistant", async () => {
    const target = "sensor.push_ups_target_to_date";
    const hass = heatHass({ ...CHALLENGE, entities: { ...ENTITIES, target_to_date: target } });
    hass.states[target] = entity(target, "60");
    const card = await heatCard(hass);
    const before = vi.mocked(card.hass!.callWS).mock.calls.length;
    card.hass = { ...card.hass!, states: { ...card.hass!.states, [target]: entity(target, "80") } };
    await settle(card);
    const calls = vi.mocked(card.hass!.callWS).mock.calls.slice(before);
    expect(calls.filter(([msg]) => msg.type === "daily_challenge/history")).toHaveLength(1);
  });

  it("retries a failed history load later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const hass = heatHass();
    const callWS = hass.callWS;
    let fail = true;
    hass.callWS = vi.fn(async (msg: { type: string }) => {
      if (msg.type === "daily_challenge/history" && fail) {
        throw new Error("starting");
      }
      return callWS(msg);
    }) as unknown as HomeAssistant["callWS"];
    const card = await heatCard(hass);
    expect(root(card).querySelector(".heatmap")).toBeNull();
    fail = false;
    vi.setSystemTime(Date.now() + LOOKUP_RETRY_MS + 1);
    card.hass = { ...hass, states: { ...hass.states } };
    await settle(card);
    expect(root(card).querySelector(".heatmap")).not.toBeNull();
  });

  it("moves through the calendar with the keyboard", async () => {
    const card = await heatCard();
    const focusable = () =>
      [...root(card).querySelectorAll("rect")].filter((rect) => rect.getAttribute("tabindex") === "0");
    expect(focusable().map((rect) => rect.dataset.date)).toEqual(["2026-11-04"]);
    const key = async (name: string) => {
      focusable()[0].dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
      await settle(card);
    };
    await key("ArrowUp");
    expect(focusable()[0].dataset.date).toBe("2026-11-03");
    await key("ArrowLeft");
    expect(focusable()[0].dataset.date).toBe("2026-10-27");
    await key("ArrowRight");
    await key("ArrowDown");
    await key("ArrowDown");
    // There is no day after the last one: focus stays.
    expect(focusable()[0].dataset.date).toBe("2026-11-04");
    await key("Home");
    await key("End");
    await key("ArrowUp");
    await key("Tab");
    await key("Enter");
    expect(text(root(card).querySelector(".dialog-title"))).toBe("Tuesday, November 3, 2026");
    expect(cell(card, "2026-11-03").getAttribute("role")).toBe("button");
    expect(cell(card, "2026-10-01").getAttribute("role")).toBe("presentation");
  });

  it("drops the dialog and the celebration when the card changes", async () => {
    const card = await heatCard();
    await openDay(card, "2026-11-02");
    card.setConfig({ type: `custom:${CARD_TYPE}`, entity: "number.other_today" });
    await settle(card);
    expect(dialog(card)).toBeNull();
  });

  it("focuses the dialog input after a click on another day", async () => {
    const card = await heatCard();
    await openDay(card, "2026-11-02");
    const active = (card.shadowRoot as ShadowRoot).activeElement;
    expect(active?.classList.contains("day-input")).toBe(true);
  });

  it("colours a made-up day without a value as fulfilled", async () => {
    const hass = heatHass();
    const callWS = hass.callWS;
    hass.callWS = vi.fn(async (msg: { type: string }) =>
      msg.type === "daily_challenge/history"
        ? {
            ...HEAT_HISTORY,
            days: { "2026-11-03": 40 },
            fulfilled: { ...HEAT_HISTORY.fulfilled, "2026-11-02": true },
          }
        : callWS(msg),
    ) as unknown as HomeAssistant["callWS"];
    const card = await heatCard(hass);
    expect(cell(card, "2026-11-02").getAttribute("class")).toContain("fulfilled");
  });

  it("skips renders for changes of other entities", async () => {
    const card = await heatCard();
    const before = card.renderRoot.querySelector(".heatmap");
    const builds = vi.spyOn(card as unknown as { _buildHeatmap: () => unknown }, "_buildHeatmap");
    const renders = vi.spyOn(card as unknown as { render: () => unknown }, "render");
    card.hass = {
      ...card.hass!,
      states: { ...card.hass!.states, "sensor.power": entity("sensor.power", "5") },
    };
    await settle(card);
    expect(renders).not.toHaveBeenCalled();
    expect(card.renderRoot.querySelector(".heatmap")).toBe(before);
    // A change of the challenge renders again.
    card.hass = {
      ...card.hass!,
      states: { ...card.hass!.states, [ENTITIES.today]: entity(ENTITIES.today, "16") },
    };
    await settle(card);
    expect(text(root(card).querySelector(".number"))).toBe("16");
    // Same history: the calendar comes from the cache.
    expect(renders).toHaveBeenCalled();
    expect(builds).not.toHaveBeenCalled();
  });

  it("looks the challenge up again after it was reloaded", async () => {
    const card = await heatCard();
    const lists = () =>
      vi.mocked(card.hass!.callWS).mock.calls.filter(([msg]) => msg.type === "daily_challenge/list")
        .length;
    const before = lists();
    const set = async (state: string) => {
      card.hass = {
        ...card.hass!,
        states: { ...card.hass!.states, [ENTITIES.today]: entity(ENTITIES.today, state) },
      };
      await settle(card);
    };
    await set("unavailable");
    await set("15");
    expect(lists()).toBe(before + 1);
  });

  it("offers grid options for the sections view", async () => {
    const card = await heatCard();
    expect(card.getGridOptions()).toEqual({ columns: 6, min_columns: 6, rows: "auto" });
  });
});

describe("celebration", () => {
  const MILESTONE = "event.push_ups_milestone";
  const WITH_MILESTONE: ChallengeInfo = {
    ...CHALLENGE,
    entities: { ...ENTITIES, milestone: MILESTONE },
  };

  function milestoneState(state: string, attributes: Record<string, unknown> = {}) {
    return { entity_id: MILESTONE, state, attributes };
  }

  async function update(
    card: DailyChallengeCard,
    states: Record<string, HassEntity>,
  ): Promise<void> {
    card.hass = { ...(card.hass as HomeAssistant), states: { ...card.hass?.states, ...states } };
    await settle(card);
  }

  async function celebrationCard(
    config: Partial<DailyChallengeCardConfig> = {},
  ): Promise<DailyChallengeCard> {
    const hass = makeHass({}, [WITH_MILESTONE]);
    hass.states[MILESTONE] = milestoneState("unknown", { event_type: null });
    const card = document.createElement(CARD_TYPE);
    card.setConfig({ type: `custom:${CARD_TYPE}`, entity: ENTITIES.today, ...config });
    card.hass = hass;
    document.body.appendChild(card);
    await settle(card);
    await update(card, {});
    return card;
  }

  function celebration(card: DailyChallengeCard): Element | null {
    return root(card).querySelector(".celebration");
  }

  it("throws confetti when today's goal is reached, then clears it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const card = await celebrationCard();
    expect(celebration(card)).toBeNull();
    await update(card, {
      [ENTITIES.goal_reached_today]: entity(ENTITIES.goal_reached_today, "on"),
    });
    expect(root(card).querySelectorAll(".confetti")).toHaveLength(24);
    expect(root(card).querySelector(".celebration-message")).toBeNull();
    vi.advanceTimersByTime(CELEBRATION_MS);
    await settle(card);
    expect(celebration(card)).toBeNull();
  });

  it("names the milestone", async () => {
    const card = await celebrationCard();
    await update(card, {
      [MILESTONE]: milestoneState("2026-11-04T11:00:00+00:00", {
        event_type: "streak",
        value: 7,
      }),
    });
    expect(text(root(card).querySelector(".celebration-message"))).toBe(
      "7 days in a row!",
    );
    await update(card, {
      [MILESTONE]: milestoneState("2026-11-04T11:00:01+00:00", {
        event_type: "best_day",
        value: 1250,
      }),
    });
    expect(text(root(card).querySelector(".celebration-message"))).toBe(
      "New best day: 1,250 repetitions!",
    );
    for (const [kind, message] of [
      ["best_streak", "New best streak: 9 days!"],
      ["total", "9 repetitions in total!"],
    ]) {
      await update(card, {
        [MILESTONE]: milestoneState(`2026-11-04T11:00:0${kind.length}+00:00`, {
          event_type: kind,
          value: 9,
        }),
      });
      expect(text(root(card).querySelector(".celebration-message"))).toBe(message);
    }
  });

  it("does not celebrate on load, after a restart or when switched off", async () => {
    const hass = makeHass({ goal_reached_today: "on" }, [WITH_MILESTONE]);
    hass.states[MILESTONE] = milestoneState("2026-11-04T10:00:00+00:00", {
      event_type: "streak",
      value: 7,
    });
    const card = document.createElement(CARD_TYPE);
    card.setConfig({ type: `custom:${CARD_TYPE}`, entity: ENTITIES.today });
    card.hass = hass;
    document.body.appendChild(card);
    await settle(card);
    expect(celebration(card)).toBeNull();

    await update(card, { [MILESTONE]: milestoneState("unavailable") });
    await update(card, {
      [MILESTONE]: milestoneState("2026-11-04T10:00:00+00:00", { event_type: "streak", value: 7 }),
    });
    expect(celebration(card)).toBeNull();

    const off = await celebrationCard({ show_celebration: false });
    await update(off, {
      [ENTITIES.goal_reached_today]: entity(ENTITIES.goal_reached_today, "on"),
    });
    expect(celebration(off)).toBeNull();
  });

  it("stops a celebration when the card leaves the page", async () => {
    const card = await celebrationCard();
    await update(card, {
      [ENTITIES.goal_reached_today]: entity(ENTITIES.goal_reached_today, "on"),
    });
    expect(celebration(card)).not.toBeNull();
    card.remove();
    document.body.appendChild(card);
    await settle(card);
    expect(celebration(card)).toBeNull();
  });

  it("does not celebrate what happened while the card was away", async () => {
    const card = await celebrationCard();
    card.remove();
    card.hass = {
      ...(card.hass as HomeAssistant),
      states: {
        ...card.hass?.states,
        [ENTITIES.goal_reached_today]: entity(ENTITIES.goal_reached_today, "on"),
      },
    };
    document.body.appendChild(card);
    await settle(card);
    expect(celebration(card)).toBeNull();
  });

  it("ignores a milestone without a value or of an unknown kind", async () => {
    const card = await celebrationCard();
    await update(card, {
      [MILESTONE]: milestoneState("2026-11-04T11:00:00+00:00", { event_type: "other", value: 3 }),
    });
    expect(root(card).querySelector(".celebration-message")).toBeNull();
    expect(celebration(card)).not.toBeNull();
    await update(card, {
      [MILESTONE]: milestoneState("2026-11-04T11:00:01+00:00", { event_type: "streak" }),
    });
    expect(root(card).querySelector(".celebration-message")).toBeNull();
  });
});

describe("person", () => {
  const ANNA: ChallengeInfo = { ...CHALLENGE, person: "person.anna" };

  function annaState(name: string, picture?: string): HassEntity {
    return {
      entity_id: "person.anna",
      state: "home",
      attributes: { friendly_name: name, ...(picture ? { entity_picture: picture } : {}) },
    };
  }

  it("shows no avatar without a person", async () => {
    const card = await createCard();
    expect(root(card).querySelector(".header .avatar")).toBeNull();
  });

  it("shows the person's picture next to the name", async () => {
    const hass = makeHass({}, [ANNA]);
    hass.states["person.anna"] = annaState("Anna Muster", "/api/image/anna.jpg");
    const card = await createCard(hass);
    const avatar = root(card).querySelector(".header .avatar");
    expect(avatar?.getAttribute("aria-label")).toBe("Anna Muster");
    expect(avatar?.querySelector("img")?.getAttribute("src")).toBe("/api/image/anna.jpg");
    expect(avatar?.nextElementSibling?.classList.contains("name")).toBe(true);
  });

  it("falls back to initials and follows changes of the person", async () => {
    const hass = makeHass({}, [ANNA]);
    hass.states["person.anna"] = annaState("Anna Muster");
    const card = await createCard(hass);
    expect(text(root(card).querySelector(".header .avatar"))).toBe("AM");

    card.hass = {
      ...card.hass!,
      states: { ...card.hass!.states, "person.anna": annaState("Anna", "/api/image/a.jpg") },
    };
    await settle(card);
    const avatar = root(card).querySelector(".header .avatar");
    expect(avatar?.querySelector("img")?.getAttribute("src")).toBe("/api/image/a.jpg");
  });

  it("shows no avatar for a person that does not exist", async () => {
    const card = await createCard(makeHass({}, [ANNA]));
    expect(root(card).querySelector(".header .avatar")).toBeNull();
  });
});
