"""
InvenTree plugin: OMG Harness Import.

Reconciles OMG Harness component lists and harness BOMs against
InvenTree's real part database, and imports/updates harness BOMs pulled from
OMG's design tool. Everything Mouser (the Import from Supplier wizard,
creating parts from Mouser, Mouser orders) is the Mouser Integration plugin
(inventree-mouser, installed with this one); OMG's part data reaches it
through the two mouser_* hooks below.

Mixins used:
- AppMixin:            ships this plugin's own DB models (ImportBatch,
                        UnresolvedImportItem, OmgUserCredential,
                        HarnessImportJob). No migrations folder - the
                        tables are created by syncdb during `invoke
                        update`, which adds new tables but never changes
                        existing ones; see models.py's docstring before
                        changing any model.
                        Blanks-needed and contacts-consumed data live as
                        native InvenTree Part Parameters + Related Parts
                        instead of a bespoke plugin model — see
                        inventree_native_lookup.py for why and how.
- UrlsMixin:            exposes api.py's urlpatterns under /plugin/<slug>/...
- SettingsMixin:        renders the settings below in InvenTree's own
                        Plugin Settings UI — this is where OMG credentials
                        get set up from the InvenTree side, no separate
                        config file needed.
- EventMixin:           wire gauge auto-fill - saving "Gauge mm2" or "Gauge AWG"
                        on a part fills the other one if blank, from OMG's AWG / mm²
                        table (gauge_autofill.py).
- ValidationMixin:      refuses a Gauge AWG that isn't a standard size, or a
                        Gauge mm2 that isn't a number (gauge_autofill.py).
- Selection lists:      edits to OMG's lists in InvenTree guarded (list_guard.py - Django signals):
                        OMG's own words can't be changed, a value in use can't be switched off or
                        deleted, a renamed value is carried to every part.
- UserInterfaceMixin:   "Sync with OMG" on a
                        harness's own part detail page. There's no
                        native InvenTree mechanism for "trigger a custom
                        backend action from a part's page", so this one
                        genuinely needs a panel. Shows on any assembly
                        part; the button re-runs import_or_update_harness_bom
                        for that part's IPN — same action whether it's the
                        first import or a re-sync after OMG design
                        changes. The import runs on InvenTree's background
                        worker (harness_import_job.py) and the panel polls
                        for the result, so a big harness can't hit the web
                        server's request timeout. See sync_panel/ for source, static/ for
                        the compiled output (built and verified the same
                        way as the earlier Mouser panel was).

Install: pip install -e this plugin, enable it from InvenTree's Plugins
admin page, run `invoke update` (creates this plugin's tables via syncdb -
there are no migrations, see models.py), then set
the OMG_* settings below from InvenTree's Plugin Settings UI. The Mouser keys
and the Mouser supplier Company are set on the Mouser Integration plugin.
"""

from plugin import InvenTreePlugin
from plugin.mixins import (AppMixin, EventMixin, ScheduleMixin, SettingsMixin, UrlsMixin, UserInterfaceMixin,
                           ValidationMixin)

from .version import OMG_IMPORT_PLUGIN_VERSION


# OMG's selection lists guarded when edited in InvenTree (list_guard.py) - Django signals, hooked once at load
from .list_guard import connect as _connect_list_guard  # noqa: E402

_connect_list_guard()

# Links removed in InvenTree: sent to OMG as Not a match (auto_link.py) - hooked once at load
from .auto_link import connect as _connect_auto_link  # noqa: E402

_connect_auto_link()


class OmgHarnessImportPlugin(AppMixin, UrlsMixin, SettingsMixin, UserInterfaceMixin, EventMixin,
                             ValidationMixin, ScheduleMixin, InvenTreePlugin):
    NAME = "OmgHarnessImport"
    SLUG = "omg-harness-import"
    TITLE = "OMG Harness Import"
    DESCRIPTION = ("Imports/updates harness BOMs from OMG Harness and reconciles components against InvenTree. "
                   "Mouser is the Mouser Integration plugin (inventree-mouser), with OMG's part data added.")
    VERSION = OMG_IMPORT_PLUGIN_VERSION
    # InvenTree 1.2+ only (generic common.models parameters; the 1.1 support
    # was removed). InvenTree refuses to load the plugin on anything older.
    MIN_VERSION = "1.2.0"
    AUTHOR = "Tyler / OMG Harness"

    SETTINGS = {
        # --- OMG credentials — set these up here, from InvenTree's side ---
        "OMG_HARNESS_API_URL": {
            "name": "OMG Harness API URL",
            "description": "The web address of your OMG Harness account, e.g. https://omg.example.com",
            "default": "",
        },
        "OMG_HARNESS_API_TOKEN": {
            "name": "OMG InvenTree User Token",
            "description": "Lets this plugin search and pull harness designs from your OMG Harness "
                            "account. Generate it in OMG: Component Settings > InvenTree connection > Service account token, and paste it "
                            "here. This is a different credential from the InvenTree Webhook Token "
                            "below — they're not interchangeable, so don't paste one where the other "
                            "goes.",
            "default": "",
            "protected": True,
        },
        "OMG_INBOUND_WEBHOOK_TOKEN": {
            "name": "InvenTree Webhook Token",
            "description": "Lets OMG know it's really this plugin reporting back after an import — "
                            "which parts matched, and which need a person to look at them. Copy this "
                            "exact value from OMG: Component Settings > InvenTree connection > Webhook token (it's generated "
                            "automatically there, not something you make up yourself). Different "
                            "credential from the OMG InvenTree User Token above — copying the wrong "
                            "one here will make imports work fine but reports back to OMG silently "
                            "fail.",
            "default": "",
            "protected": True,
        },
        "OMG_PENDING_CATEGORY": {
            "name": "Pending parts category",
            "description": "Where the 'Mouser Import - Pending Parts' dashboard item puts parts it creates for OMG, "
                           "to be moved to their own category. Blank = 'OMG Pending Parts' is created the first time.",
            "model": "part.partcategory",
        },
        "OMG_CHANGE_CHECK": {
            "name": "OMG harness check",
            "description": "Before saving a Component Type or Cavity Map, making a part inactive, deleting a part or "
                           "removing a related part, ask OMG whether it would break a harness. Refuse: InvenTree "
                           "refuses it with OMG's reason. Warn: it's saved and OMG records it. Off: OMG isn't asked. "
                           "If OMG can't be reached the change is saved and the part flagged for OMG to catch up.",
            "choices": [("refuse", "Refuse"), ("warn", "Warn"), ("off", "Off")],
            "default": "refuse",
        },
        "OMG_BUILD_CHECK": {
            "name": "OMG build check",
            "description": "Before a new build order of an OMG harness is made (by hand or by another plugin, e.g. "
                           "Sales Order Builds), check its BOM is still what OMG last synced: not changed in "
                           "InvenTree since, no review items left open, and (asking OMG, 5 s) not changed in OMG "
                           "since. Refuse: the build isn't made, with the reason. Warn: it's made and the problems "
                           "are kept in its metadata (omg_build_check). Off: no check. If OMG can't be reached "
                           "the InvenTree checks still apply and the OMG one is skipped (noted on the build).",
            "choices": [("refuse", "Refuse"), ("warn", "Warn"), ("off", "Off")],
            "default": "refuse",
        },
        "OMG_TEMPLATE_NAME": {
            "name": "Housing template name",
            "description": "How the InvenTree template a housing's versions sit under is named - {base} is the part "
                           "number its pattern reads (DT04-2P), e.g. '{base} family'. Templates are never stocked, "
                           "bought or used in a BOM: every real part is a variant.",
            "default": "{base} family",
        },
        "AMBIGUOUS_SEARCH_LIMIT": {
            "name": "Ambiguous candidate limit",
            "description": "When a part number matches several InvenTree parts (by name/IPN containing it), "
                           "the most candidates to list on its 'ambiguous' review item for you to pick from (1-100).",
            "default": 10,
            "validator": int,
        },
    }

    # --- ScheduleMixin: parts changed here that OMG hasn't heard about yet (omg_refresh.retry_pending) ---
    SCHEDULED_TASKS = {
        "omg_sync_retry": {"func": "retry_omg_sync", "schedule": "I", "minutes": 5},
    }

    def retry_omg_sync(self, *args, **kwargs):
        """Report the parts flagged "Changed in InvenTree - OMG not updated" to OMG again, and what's waiting for OMG
        (Not a match, auto-links)."""
        from .dismissed import flush
        from .omg_refresh import retry_pending
        flush()                         # Not a match / auto-links waiting for OMG
        return retry_pending()

    # --- Mouser Integration plugin hooks (inventree-mouser's hooks.py) ---

    def mouser_import_parameters(self, data):
        """
        OMG's parameters for a Mouser listing (Component Type, gauges, colours,
        contact count, series, side... under OMG's template names -
        mouser_parameters.py), offered first on the Parameters step of the
        Import from Supplier wizard. Nothing if OMG can't be reached.
        """
        from .mouser_parameters import omg_parameters, report_unmapped
        from .part_setup import omg_part_config
        from .selection_lists import lists_for_roles
        config, _error = omg_part_config(self)
        if not config:
            return []
        unmapped = []
        out = omg_parameters(data, config, lists=lists_for_roles(config), unmapped=unmapped)
        report_unmapped(unmapped)          # listed on OMG's Component Settings > External mappings to map
        return out

    def mouser_part_created(self, part, data, source):
        """
        A part the Mouser plugin just created outside the wizard (its order
        import, after the purchase order is committed): OMG's parameters set on
        it, only where the part has none yet. Only for harness parts: one OMG
        is waiting for (a pending part - its kind gives the Component Type), or
        one Mouser files under a harness category (mouser_parameters.
        harness_listing - type guessed from the listing). A fuse or an IC on
        the same order is left alone. Returns notes for values that couldn't
        be set.
        """
        from .mouser_parameters import harness_listing
        from .pending_parts import _set_omg_parameters, pending_kind
        kind = pending_kind(data.get("mpn"), data.get("spn"))
        if kind is None and not harness_listing(data):
            return []
        return _set_omg_parameters(part, data, kind)

    # --- EventMixin: wire gauge auto-fill (gauge_autofill.py) and telling OMG (omg_refresh.py) ---
    # Needs InvenTree's "Enable event integration" plugin setting and the
    # background worker. Parameter, related-part and part create / save events.

    def wants_process_event(self, event):
        from .omg_refresh import events
        return event in events()

    def process_event(self, event, *args, **kwargs):
        from .gauge_autofill import parameter_events, process_gauge_event
        from .omg_refresh import process_refresh_event
        if event in parameter_events():
            from .key_tidy import process_key_event
            process_gauge_event(self, event, **kwargs)
            process_key_event(self, event, **kwargs)     # "coded 1" typed in InvenTree saved as "1", like OMG
        process_refresh_event(event, **kwargs)      # OMG re-reads the changed part

    # --- ValidationMixin: gauge values (gauge_autofill.validate_gauge_value) ---

    def validate_parameter(self, parameter, data):
        from .change_check import check_parameter
        from .gauge_autofill import validate_gauge_value
        from .fits_check import validate_fits
        from .required_accessories import validate_required
        from .selection_lists import validate_list_items
        validate_gauge_value(self, parameter, data)
        result = validate_list_items(self, parameter, data)
        validate_required(self, parameter, data)
        validate_fits(self, parameter, data)
        check_parameter(parameter, data)         # last: only a value that's otherwise fine is put to OMG
        return result

    # --- ValidationMixin: OMG's harness check (change_check.py) ---

    def validate_model_instance(self, instance, deltas=None):
        # Returns None on purpose - True would stop InvenTree asking any other validation plugin.
        from .build_check import check_build
        from .change_check import check_instance
        from .family_guard import check_instance as check_family
        check_instance(instance)
        check_build(instance)
        check_family(instance)

    def validate_model_deletion(self, instance):
        from .change_check import check_delete
        check_delete(instance)

    def setup_urls(self):
        from . import api
        return api.urlpatterns

    def get_ui_dashboard_items(self, request, context: dict, **kwargs):
        """
        "Import harness from OMG" — a genuine gap found on review:
        HarnessSearchProxyView and HarnessImportView (search-and-import)
        existed as working backend endpoints with no frontend calling
        them anywhere in this project. Built now, as a dashboard item
        rather than a panel — importing by name/IPN creates or finds
        its own Part (see harness_import.py's auto-create), unrelated
        to whatever record a get_ui_panels target_model would scope to,
        so there's no natural existing-record page this belongs on.
        get_ui_dashboard_items itself is confirmed working, not
        inferred — fetched directly from InvenTree's own real sample
        plugin source (plugin/samples/integration/user_interface_sample.py).
        """
        return [{
            "key": "omg-import-harness",
            "title": "Import harness from OMG",
            "description": "Search OMG's harness part numbers and import them into InvenTree.",
            "icon": "ti:file-import:outline",
            "source": self.plugin_static_file("ImportHarnessPanel.js:RenderOMGImportHarnessDashboardItem"),
            # Height bumped again (3 -> 5 -> 8): even at 5, the success/
            # error Alert (which can include the "Review in InvenTree"
            # button) pushed the results list itself out of the visible
            # area whenever both were showing at once - the widget never
            # scrolls its own outer height, only the results list does
            # (see ImportHarnessPanel.tsx's own maxHeight on that Stack),
            # so the fixed dashboard-grid height has to actually fit
            # credential badges + search row + message + a few results
            # together, not just whichever one the person is looking at
            # in the moment.
            "options": {"width": 4, "height": 8},
        }, {
            "key": "omg-parts",
            "title": "OMG Parts",
            "description": "Pending: parts picked from Mouser in OMG that aren't in InvenTree yet - import them into "
                           "the pending category. Needs setup: parts OMG uses that are missing what OMG needs "
                           "(OMG's Part Data Check).",
            "icon": "ti:package-import:outline",
            "source": self.plugin_static_file("PendingPartsPanel.js:RenderOMGPartsDashboardItem"),
            # its tabs scroll inside the tile (PendingPartsPanel.tsx) - taller so Fill & relate has room
            "options": {"width": 6, "height": 12},
        }]

    def get_ui_panels(self, request, context: dict, **kwargs):
        """
        Two panels, dispatched by target_model:
          'part'       -> "OMG Harness" — link or sync, depending on state
          'salesorder' -> "Parts List" (see confidence note below)

        "OMG Harness" — shown on every assembly part (not gated by the
        marker parameter anymore). Panel.tsx checks
        HARNESS_MARKER_PARAM itself and renders one of two
        flows: not yet linked -> search OMG and link this exact part;
        already linked -> sync/re-import its BOM. One panel with two
        states, so linking and then syncing reads as one continuous
        flow on the part's own page rather than two separate things to
        discover (the dashboard-only import flow that predated this).

        "Parts List" (Sales Order) — shown for every Sales Order
        unconditionally (no equivalent marker check needed — a sales
        order can contain both harness and non-harness line items, so
        gating this the same way wouldn't make sense). `target_model ==
        'salesorder'` is confirmed, not inferred: a real, current
        official InvenTree sample plugin explicitly uses `target_model
        == 'purchaseorder'` for a working panel, and InvenTree's own
        Report Context docs independently list `salesorder` as a
        canonical model-type keyword. SalesOrderLineItem's exact field
        names (`part`/`quantity`) are confirmed too, via a real
        third-party plugin's production code — see
        so_export_panel_source/README.md for the full source trail.
        """
        panels = []
        target_model = context.get("target_model")

        if target_model == "salesorder" and context.get("target_id"):
            panels.append({
                "key": "omg-so-parts-list",
                "title": "Parts List",
                "icon": "ti:file-spreadsheet:outline",
                "source": self.plugin_static_file("SOExportPanel.js:RenderOMGSalesOrderPartsListPanel"),
            })
            return panels

        if target_model != "part" or not context.get("target_id"):
            return panels

        from .inventree_native_lookup import HARNESS_MARKER_PARAM, get_part_parameter_str

        from part.models import Part
        part = Part.objects.filter(pk=context["target_id"]).first()
        if not part:
            return panels

        # "OMG Setup" on every part (wires, connectors, contacts, seals, blanks, accessories): one panel with tabs -
        # Details (Component Type and what OMG needs), Cavities (connectors) and Accessories / Fits (connectors and
        # accessories). The panel decides its tabs from the part's saved type, so a type saved there shows its tabs
        # straight away. An assembly gets it too - one built in InvenTree (a splice plug, a resistor plug: one of the
        # accessory types or InvenTree Only) and a plug designed in OMG (the fields its design sets are locked there,
        # with a link to its Plug Designer page) - but not an OMG harness.
        # A loop / splice plug designed in OMG is both: a part harnesses fit (OMG Setup, its design's fields locked)
        # and a small harness of its own whose BOM is synced from OMG (the sync panel) - whatever its marker says.
        is_omg_harness = (get_part_parameter_str(part, HARNESS_MARKER_PARAM) or "").strip().lower() == "true"
        component_type = ""
        designed_plug = False
        if part.assembly:
            from .part_setup import _role_template, omg_part_config
            config, _error = omg_part_config(self)
            designed_plug = str(part.pk) in ((config or {}).get("omg_assembly_pages") or {})
            if not is_omg_harness:
                type_name = _role_template(config or {}, "part.component_type")
                component_type = (get_part_parameter_str(part, type_name) if type_name else "") or ""
        from .panel_rules import part_panels
        setup, sync = part_panels(part.assembly, is_omg_harness, component_type, designed_plug)
        if setup:
            panels.append({
                "key": "omg-part-setup",
                "title": "OMG Setup",
                "icon": "ti:list-check:outline",
                "source": self.plugin_static_file("PartSetupPanel.js:RenderOMGPartSetupPanel"),
            })

        # Shown for any assembly now, not just ones already linked —
        # Panel.tsx itself checks is_omg_harness (via the same part
        # parameter, queried through context.api) and renders either
        # the "link this part to an OMG harness" flow or the existing
        # "sync/re-import BOM" flow depending on what it finds. This is
        # deliberately one panel with two states rather than two
        # separate panels, so linking and then syncing feels like one
        # continuous flow on the same part page instead of two things
        # to separately discover.
        # (not one already set up as a part - a splice plug or resistor plug built in InvenTree isn't a harness)
        if sync:
            panels.append({
                "key": "omg-harness-sync",
                "title": "OMG Harness" if is_omg_harness else "Link to OMG",
                "icon": "ti:refresh:outline" if is_omg_harness else "ti:link:outline",
                "source": self.plugin_static_file("Panel.js:RenderOMGHarnessSyncPanel"),
            })
        return panels
