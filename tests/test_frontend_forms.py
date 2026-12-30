"""Submit the forms the way Home Assistant's frontend does.

The other form tests call the flows directly and may leave out whole sections. The
frontend works on the serialized form instead: it fills in the initial values itself
and refuses to submit while a required field, also one in a collapsed section, has no
value. The helpers below follow ``computeInitialHaFormData`` and ``_submitStep`` of
the frontend.
"""

from __future__ import annotations

from typing import Any

import pytest
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component

from custom_components.daily_challenge.const import DOMAIN

from .common import ClientSessionGenerator
from .conftest import START, make_options
from .test_groups import add_challenge

CONFIG_FLOW = "/api/config/config_entries/flow"
OPTIONS_FLOW = "/api/config/config_entries/options/flow"

type Fields = list[dict[str, Any]]


def initial_data(fields: Fields) -> dict[str, Any]:
    """Return the values the frontend fills in when it opens a form."""
    data: dict[str, Any] = {}
    for field in fields:
        suggested = (field.get("description") or {}).get("suggested_value")
        if suggested is not None:
            data[field["name"]] = suggested
        elif "default" in field:
            data[field["name"]] = field["default"]
        elif field.get("type") == "expandable":
            section = initial_data(field["schema"])
            if field.get("required") or section:
                data[field["name"]] = section
    return data


def missing_fields(fields: Fields, data: dict[str, Any]) -> list[str]:
    """Return the required fields without a value; any of them blocks the form."""
    missing: list[str] = []
    for field in fields:
        value = data.get(field["name"])
        if field.get("required") and value in (None, ""):
            missing.append(field["name"])
        elif field.get("type") == "expandable" and value is not None:
            missing += missing_fields(field["schema"], value)
    return missing


class Frontend:
    """The dialog of a config or options flow."""

    def __init__(self, client: Any) -> None:
        """Initialize the dialog."""
        self.client = client
        self.url = ""
        self.step: dict[str, Any] = {}

    async def _post(self, url: str, body: dict[str, Any]) -> dict[str, Any]:
        response = await self.client.post(url, json=body)
        assert response.status == 200, await response.text()
        self.step = await response.json()
        return self.step

    async def open(self, url: str, handler: str) -> None:
        """Start a flow."""
        step = await self._post(url, {"handler": handler})
        self.url = f"{url}/{step['flow_id']}"

    async def choose(self, option: str) -> None:
        """Choose an entry of a menu."""
        assert option in self.step["menu_options"]
        await self._post(self.url, {"next_step_id": option})

    async def submit(self, **entered: Any) -> dict[str, Any]:
        """Change some fields, leave the others as they are and press submit."""
        assert self.step["type"] == "form"
        fields = self.step["data_schema"]
        data = {**initial_data(fields), **entered}
        assert missing_fields(fields, data) == []
        return await self._post(
            self.url, {k: v for k, v in data.items() if v not in (None, "")}
        )


@pytest.fixture
async def frontend(
    hass: HomeAssistant, hass_client: ClientSessionGenerator
) -> Frontend:
    """Return the dialog of a signed-in user."""
    assert await async_setup_component(hass, "config", {})
    return Frontend(await hass_client())


async def test_create_challenge(hass: HomeAssistant, frontend: Frontend) -> None:
    """A name is enough, the collapsed sections need no input."""
    await frontend.open(CONFIG_FLOW, DOMAIN)
    await frontend.choose("challenge")
    step = await frontend.submit(name="Push-ups", start_date=START)
    assert step["type"] == "create_entry"
    entry = hass.config_entries.async_entries(DOMAIN)[0]
    assert dict(entry.options) == make_options(icon="mdi:trophy")


async def test_create_from_template(hass: HomeAssistant, frontend: Frontend) -> None:
    """The form of a template can be submitted unchanged."""
    await frontend.open(CONFIG_FLOW, DOMAIN)
    await frontend.choose("template")
    await frontend.submit(template="water")
    step = await frontend.submit()
    assert step["type"] == "create_entry"


async def test_submit_again_after_an_error(
    hass: HomeAssistant, frontend: Frontend
) -> None:
    """The form shown with an error keeps the sections and can be submitted."""
    await add_challenge(hass, "push_ups", "Push-ups")
    await frontend.open(CONFIG_FLOW, DOMAIN)
    await frontend.choose("challenge")
    rising = {"target_increase": 5, "target_increase_every": "month", "target_max": 50}
    step = await frontend.submit(name="Push-ups", rising_target=rising)
    assert step["errors"] == {"name": "name_exists"}
    step = await frontend.submit(name="Squats")
    assert step["type"] == "create_entry"
    options = hass.config_entries.async_entries(DOMAIN)[1].options
    assert {key: options[key] for key in rising} == rising


@pytest.mark.parametrize(
    "overrides",
    [
        {},
        {
            "source_entity": "sensor.steps",
            "source_mode": "counter",
            "milestones": ["streak"],
            "target_increase": 5,
            "target_increase_every": "month",
            "target_max": 50,
            "end_date": "2026-12-31",
        },
    ],
    ids=["defaults", "all_sections"],
)
async def test_challenge_options_unchanged(
    hass: HomeAssistant, frontend: Frontend, overrides: dict[str, Any]
) -> None:
    """Saving the options without a change keeps every setting."""
    hass.states.async_set("sensor.steps", "10")
    entry = await add_challenge(hass, "push_ups", "Push-ups", **overrides)
    before = dict(entry.options)
    await frontend.open(OPTIONS_FLOW, entry.entry_id)
    step = await frontend.submit()
    assert step["type"] == "create_entry"
    assert dict(entry.options) == before
    assert entry.title == "Push-ups"


async def test_group(hass: HomeAssistant, frontend: Frontend) -> None:
    """A group is created without a goal, and its options keep a goal."""
    members = ["anna", "tom"]
    for member in members:
        await add_challenge(hass, member, member)
    await frontend.open(CONFIG_FLOW, DOMAIN)
    await frontend.choose("group")
    step = await frontend.submit(name="Family", members=members)
    assert step["type"] == "create_entry"
    group = hass.config_entries.async_entries(DOMAIN)[2]
    assert group.options["members"] == members
    assert group.options["group_goal"] is None

    goal = {"group_goal": 500, "group_goal_period": "month"}
    hass.config_entries.async_update_entry(group, options={**group.options, **goal})
    await hass.async_block_till_done()
    before = dict(group.options)
    await frontend.open(OPTIONS_FLOW, group.entry_id)
    step = await frontend.submit()
    assert step["type"] == "create_entry"
    assert dict(group.options) == before
