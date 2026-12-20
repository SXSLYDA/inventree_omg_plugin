from django.urls import path

import requests
from rest_framework import serializers, status
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from .models import HarnessImportJob, ImportBatch, UnresolvedImportItem
from .mouser_link import mouser_search_key_set
from .omg_credentials import get_omg_credentials
from .reconciliation import push_reconciliation_to_omg, push_reconciliation_to_omg_detailed
from .resolver import import_harness_bom, resolve_item


# ---------------------------------------------------------------------
# Serializers
# ---------------------------------------------------------------------

class ComponentInputSerializer(serializers.Serializer):
    part_number = serializers.CharField(max_length=128)
    quantity = serializers.DecimalField(max_digits=12, decimal_places=4, default=1)


class ImportRequestSerializer(serializers.Serializer):
    root_part_number = serializers.CharField(max_length=128)
    components = ComponentInputSerializer(many=True)


class UnresolvedItemSerializer(serializers.ModelSerializer):
    candidates = serializers.SerializerMethodField()

    class Meta:
        model = UnresolvedImportItem
        fields = [
            "id", "batch", "part_number", "quantity", "reason", "candidate_pks", "candidates",
            "omg_object_type", "omg_object_id", "resolution", "resolved_part", "notes", "created_at",
        ]

    def get_candidates(self, obj):
        """
        Resolves candidate_pks into {pk, ipn, name} for display — the
        "Sync with OMG" panel's inline review list shows these as pick
        buttons, so it needs more than a bare pk to show someone.
        """
        if not obj.candidate_pks:
            return []
        from part.models import Part
        parts = Part.objects.filter(pk__in=obj.candidate_pks)
        return [{"pk": p.pk, "ipn": p.IPN, "name": p.name} for p in parts]


class ImportBatchSerializer(serializers.ModelSerializer):
    items = UnresolvedItemSerializer(many=True, read_only=True)

    class Meta:
        model = ImportBatch
        fields = [
            "id", "root_part_number", "root_part", "created_at", "completed_at",
            "total_items", "matched_items", "flagged_items", "items",
        ]


class HarnessImportRequestSerializer(serializers.Serializer):
    harness_part_number = serializers.CharField(max_length=120)
    category_pk = serializers.IntegerField(required=False, allow_null=True)
    # Set when this import was triggered from an EXISTING part's own
    # detail page (the "link this part to OMG" flow) rather than the
    # dashboard's search-and-import — pins the harness to this exact
    # part regardless of whether its name matches harness_part_number,
    # so linking a part the user is already looking at can never
    # accidentally create or match a different part instead.
    target_part_pk = serializers.IntegerField(required=False, allow_null=True)


# ---------------------------------------------------------------------
# BOM-string import (the original workflow: OMG posts a flat component list)
# ---------------------------------------------------------------------

class ImportView(APIView):
    """POST /plugin/omg-harness-import/import/ — see resolver.py for behavior."""
    permission_classes = [IsAuthenticated]

    def post(self, request):
        serializer = ImportRequestSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        batch = import_harness_bom(
            root_part_number=serializer.validated_data["root_part_number"],
            components=serializer.validated_data["components"],
        )
        return Response(ImportBatchSerializer(batch).data, status=status.HTTP_201_CREATED)


REVIEW_CONTEXT_TYPES = {"connector", "wire", "multicore", "accessory", "junction"}
REVIEW_CONTEXT_CHUNK = 500  # OMG's per-request limit (ReviewContextInputSerializer max_length)


def _fetch_review_context(user, items):
    """
    Live OMG details for review items that trace back to an OMG object -
    typed part number, description, label and any Mouser pending part
    (MPN, manufacturer, link). One call to OMG's /api/inventree/review-context/.

    Returns ({(omg_object_type, omg_object_id): context}, error_or_None).
    Never raises: if OMG can't be reached the queue still shows, just
    without the extra details.
    """
    wanted = [
        {"omg_object_type": i.omg_object_type, "omg_object_id": i.omg_object_id}
        for i in items if i.omg_object_type in REVIEW_CONTEXT_TYPES and i.omg_object_id
    ]
    if not wanted:
        return {}, None

    from plugin.registry import registry
    plugin = registry.get_plugin("omg-harness-import")
    omg_base_url, omg_token = get_omg_credentials(user, plugin=plugin)
    if not omg_base_url or not omg_token:
        return {}, "OMG credentials aren't configured, so OMG details can't be shown."
    # OMG accepts up to 500 items per request - send in chunks, and skip
    # duplicates (the same OMG object flagged more than once).
    unique = list({(w["omg_object_type"], w["omg_object_id"]): w for w in wanted}.values())
    rows = []
    try:
        for start in range(0, len(unique), REVIEW_CONTEXT_CHUNK):
            resp = requests.post(
                f"{omg_base_url.rstrip('/')}/api/inventree/review-context/",
                json={"items": unique[start:start + REVIEW_CONTEXT_CHUNK]},
                headers={"Authorization": f"Token {omg_token}"},
                timeout=10,
            )
            resp.raise_for_status()
            rows.extend(resp.json().get("items", []))
    except (requests.RequestException, ValueError) as exc:
        return {}, f"Couldn't load details from OMG: {exc}"
    return {(r["omg_object_type"], r["omg_object_id"]): r for r in rows if r.get("found")}, None


class UnresolvedQueueView(APIView):
    """
    GET /plugin/omg-harness-import/unresolved/ — items awaiting human review.
    GET /plugin/omg-harness-import/unresolved/?part_pk=123 — scoped to one
    harness's own review queue (via its ImportBatch history) — backs the
    "Sync with OMG" panel's inline review list, so resolving a flagged
    item doesn't require leaving InvenTree's own UI for Django admin.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        qs = UnresolvedImportItem.objects.filter(
            resolution=UnresolvedImportItem.Resolution.UNRESOLVED
        ).select_related("batch")

        part_pk = request.query_params.get("part_pk")
        if part_pk:
            qs = qs.filter(batch__root_part_id=part_pk)

        items = list(qs)
        data = UnresolvedItemSerializer(items, many=True).data
        # Per-harness queue (the sync panel): attach OMG's live details to
        # each item so it can be searched/imported without leaving the panel.
        if part_pk:
            contexts, error = _fetch_review_context(request.user, items)
            for row, item in zip(data, items):
                row["omg_context"] = contexts.get((item.omg_object_type, item.omg_object_id))
            return Response({"items": data, "omg_context_error": error})
        return Response(data)


class ResolveItemView(APIView):
    """
    POST /plugin/omg-harness-import/unresolved/<id>/resolve/
    body: {"action": "link"|"created"|"dismiss",
           "part_pk": 123, "notes": "...",
           "pending_part_id": 45, "pending_mpn": "DT04-12PA"}   <- optional

    With pending_part_id (the item is waiting on an OMG Mouser pending
    part): OMG is told first, and checks the pending part still exists,
    is still used, isn't resolved to another part, and is still for
    pending_mpn. Only if OMG accepts is the item resolved here (and the
    BOM line added) - if OMG refuses, nothing is resolved and the reason
    comes back as a 409, so a stale review item can't overwrite OMG.

    After resolving, if the item traces back to a specific OMG
    connector/wire (omg_object_type/omg_object_id set), the resolution
    is pushed straight back to OMG (see reconciliation.py) — this is
    what makes a human's manual pick here actually update the OMG-side
    InventreePartId, not just InvenTree's own review queue.
    """
    permission_classes = [IsAuthenticated]

    def post(self, request, item_id):
        item = UnresolvedImportItem.objects.get(pk=item_id)
        action = request.data.get("action")
        part_pk = request.data.get("part_pk")
        notes = request.data.get("notes", "")
        pending_part_id = request.data.get("pending_part_id")

        if pending_part_id and action in ("link", "created") and part_pk:
            ok, omg_data, error = push_reconciliation_to_omg_detailed(
                item.batch,
                resolved_pending_parts=[{
                    "pending_part_id": int(pending_part_id),
                    "inventree_pk": int(part_pk),
                    "mpn": request.data.get("pending_mpn") or "",
                }],
            )
            if not ok:
                return Response({"detail": error or "Couldn't update OMG.", "part_pk": part_pk},
                                status=status.HTTP_502_BAD_GATEWAY)
            rejected = [r for r in (omg_data or {}).get("rejected_pending_parts", [])
                        if r.get("pending_part_id") == int(pending_part_id)]
            if rejected:
                return Response({"detail": f"OMG didn't accept this link: {rejected[0].get('reason')}",
                                 "part_pk": part_pk}, status=status.HTTP_409_CONFLICT)
            try:
                resolve_item(item, action=action, part_pk=part_pk, notes=notes)
            except ValueError as exc:
                return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
            data = UnresolvedItemSerializer(item).data
            data["reconciliation_pushed"] = True
            return Response(data)

        try:
            resolve_item(item, action=action, part_pk=part_pk, notes=notes)
        except ValueError as exc:
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)

        reconciliation_pushed = True
        if item.omg_object_type and item.resolved_part_id:
            reconciliation_pushed = push_reconciliation_to_omg(
                item.batch,
                resolved_matches=[{
                    "omg_object_type": item.omg_object_type,
                    "omg_object_id": item.omg_object_id,
                    "inventree_pk": item.resolved_part_id,
                }],
            )

        data = UnresolvedItemSerializer(item).data
        data["reconciliation_pushed"] = reconciliation_pushed
        return Response(data)


class BatchDetailView(APIView):
    """GET /plugin/omg-harness-import/batches/<id>/"""
    permission_classes = [IsAuthenticated]

    def get(self, request, batch_id):
        batch = ImportBatch.objects.get(pk=batch_id)
        return Response(ImportBatchSerializer(batch).data)


class LatestBatchForPartView(APIView):
    """
    GET /plugin/omg-harness-import/batches/latest/?part_pk=123

    Backs the "OMG Harness" panel — reports both whether this part is
    linked to OMG at all (the same HARNESS_MARKER_PARAM check
    core.py's get_ui_panels uses to decide whether to show this panel
    in the first place — checked again here, server-side, rather than
    trusting the frontend to re-derive it, since the frontend has no
    reliable way to read a plugin setting or a part parameter on its
    own) and the last sync's outcome (when, matched/flagged counts), so
    the panel can render its "link" or "sync" state correctly and show
    something before anyone clicks a button. batch is null if this part
    has never been imported — a normal state, not a failure, for a
    part that might just have been marked manually and not synced yet.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        part_pk = request.query_params.get("part_pk")
        if not part_pk:
            return Response({"detail": "part_pk is required."}, status=status.HTTP_400_BAD_REQUEST)

        from part.models import Part
        from .inventree_native_lookup import get_part_parameter_str

        part = Part.objects.filter(pk=part_pk).first()
        if not part:
            return Response({"detail": f"No part found with pk {part_pk}."}, status=status.HTTP_404_NOT_FOUND)

        from .inventree_native_lookup import HARNESS_MARKER_PARAM
        is_linked = (get_part_parameter_str(part, HARNESS_MARKER_PARAM) or "").strip().lower() == "true"

        batch = ImportBatch.objects.filter(root_part_id=part_pk).order_by("-created_at").first()
        return Response({
            "is_linked": is_linked,
            "batch": ImportBatchSerializer(batch).data if batch else None,
        })


class WorkOnInOmgUrlView(APIView):
    """
    GET /plugin/omg-harness-import/work-on-url/?part_pk=123

    Builds the OMG deep link for "work on this harness" (see OMG's
    omg_deep_link.py) — server-side, so the frontend panel never needs
    to know OMG_HARNESS_API_URL or construct the URL itself, just open
    whatever's returned. Uses this InvenTree part's own IPN, since
    that's what OMG matches harnesses by throughout this whole project.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        part_pk = request.query_params.get("part_pk")
        if not part_pk:
            return Response({"detail": "part_pk is required."}, status=status.HTTP_400_BAD_REQUEST)

        from part.models import Part
        part = Part.objects.filter(pk=part_pk).first()
        # REFACTORED: was `if not part or not part.IPN` — a real
        # screenshot of this project's actual InvenTree "Edit Part" form
        # confirmed IPN is genuinely never used (empty, not required)
        # while the real part number goes into `name` (the actually-
        # required field). This check would have failed for basically
        # every real harness part in this system before this fix, since
        # none of them have IPN set at all.
        identifier = part.name if part else None
        if not part or not identifier:
            return Response({"detail": "Part not found, or has no name set."}, status=status.HTTP_400_BAD_REQUEST)

        from plugin.registry import registry
        plugin = registry.get_plugin("omg-harness-import")
        omg_base_url, _token = get_omg_credentials(request.user, plugin=plugin)  # deep link uses the browser's own OMG session, not this token

        if not omg_base_url:
            return Response({"detail": "OMG Harness isn't configured — set it in plugin settings, or ask an admin to set up your personal OMG credential."}, status=status.HTTP_503_SERVICE_UNAVAILABLE)

        return Response({"url": f"{omg_base_url.rstrip('/')}/harness/work-on/{identifier}/"})


# ---------------------------------------------------------------------
# Pending parts (Mouser-sourced components not yet in InvenTree)
# ---------------------------------------------------------------------

class BulkFillView(APIView):
    """
    The OMG Parts widget's "Auto-fill" tab (bulk_fill.py).
    GET  /plugin/omg-harness-import/bulk-fill/[?category=<pk>] - what would be
         filled: each part's Component Type and values for its BLANK
         parameters, worked out from its description and category. Writes nothing.
    POST /plugin/omg-harness-import/bulk-fill/ {"items": [{part, values}]} -
         write the ticked values (never over a value a part has). Needs
         permission to change parts.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from plugin.registry import registry
        from .bulk_fill import preview
        from .part_setup import omg_part_config
        config, error = omg_part_config(registry.get_plugin("omg-harness-import"))
        if error:
            return Response({"error": error, "items": []})
        category = request.query_params.get("category")
        return Response({"error": None, **preview(None, config, int(category) if category and category.isdigit() else None)})

    def post(self, request):
        from plugin.registry import registry
        from .bulk_fill import apply
        from .part_setup import omg_part_config
        if not (request.user.is_superuser or request.user.has_perm("part.change_part")):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        items = request.data.get("items") or []
        if not isinstance(items, list) or not items:
            return Response({"detail": "Tick at least one part."}, status=status.HTTP_400_BAD_REQUEST)
        config, error = omg_part_config(registry.get_plugin("omg-harness-import"))
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        return Response(apply(None, config, items))



class RelateSeriesView(APIView):
    """
    The OMG Parts widget's "Relate" step (relate_series.py - OMG works the links out and keeps Not a match, the
    auto-link log and whether auto-linking is on).
    GET  /plugin/omg-harness-import/relate-series/ - every connector and what it isn't related to yet: the contacts
         / seals / blanks of its Cavity Map's series, and the accessories / plug-in parts / mating half OMG's rules
         fit to it - with what auto-linking made lately (recent) and whether it's on (auto). Writes nothing.
    POST /plugin/omg-harness-import/relate-series/ {"items": [{part, add: [pk]}]} - relate the ticked ones
         (never un-relates). Needs permission to change parts.
    POST /plugin/omg-harness-import/relate-series/ {"auto": true | false} - auto-linking on / off (staff only).
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from plugin.registry import registry
        from .part_setup import omg_part_config
        from .relate_series import preview
        from .auto_link import recent
        config, error = omg_part_config(registry.get_plugin("omg-harness-import"))
        if error:
            return Response({"error": error, "items": []})
        found = preview(config)
        return Response({**found, "recent": recent(), "auto": bool(found.get("auto_link"))})

    def post(self, request):
        from plugin.registry import registry
        from .part_setup import omg_part_config
        from .relate_series import apply
        if "auto" in request.data:
            if not request.user.is_staff:
                return Response({"detail": "Only staff turn auto-linking on or off."}, status=status.HTTP_403_FORBIDDEN)
            from .auto_link import set_auto
            try:
                return Response({"auto": set_auto(request.data.get("auto"))})
            except ValueError as exc:
                return Response({"detail": str(exc)}, status=status.HTTP_502_BAD_GATEWAY)
        if not (request.user.is_superuser or request.user.has_perm("part.change_part")):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        items = request.data.get("items") or []
        if not isinstance(items, list) or not items:
            return Response({"detail": "Tick at least one connector."}, status=status.HTTP_400_BAD_REQUEST)
        config, error = omg_part_config(registry.get_plugin("omg-harness-import"))
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        return Response(apply(config, items, user=request.user))


class LinksStatusView(APIView):
    """
    GET  /plugin/omg-harness-import/links-status/ - the Relate step's status line: OMG's own status (version, how
         current its copy of the parts is, its problems), what's waiting here to reach OMG (waiting, stuck, oldest),
         and whether this OMG is new enough (ready, needs).
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from .dismissed import flush, waiting_summary
        from .relate_series import omg_status
        flush()
        st, error = omg_status(force=True)
        return Response({"omg": st, "error": error, "ready": error is None, "outbox": waiting_summary()})


class LinkBatchesView(APIView):
    """
    GET  /plugin/omg-harness-import/link-batches/ - OMG's latest Relate presses and auto-link runs.
    POST /plugin/omg-harness-import/link-batches/ {"undo": batch} - take that batch's links off again (OMG does it;
         they're offered again, not made Not a match). Needs permission to change parts.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from .part_setup import omg_call
        data, error = omg_call("get", "/api/parts/links/batches/")
        return Response({"batches": (data or {}).get("batches") or [], "error": error})

    def post(self, request):
        from .part_setup import omg_call
        if not (request.user.is_superuser or request.user.has_perm("part.change_part")):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        data, error = omg_call("post", "/api/parts/links/batches/", {"undo": request.data.get("undo")}, timeout=120)
        if error:
            return Response({"detail": error}, status=status.HTTP_502_BAD_GATEWAY)
        return Response(data)


class SeriesShareView(APIView):
    """
    The OMG Parts widget's "Share series" step (series_share.py).
    GET  /plugin/omg-harness-import/series-share/ - seals, blanks and accessories of one family (type and first
         series) and the series others of it also fit that they don't list. Writes nothing.
    POST /plugin/omg-harness-import/series-share/ {"items": [{part, add: [series]}]} - add the ticked series to
         each part's own list. Needs permission to change parts.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from plugin.registry import registry

        from .part_setup import omg_part_config
        from .series_share import preview
        config, error = omg_part_config(registry.get_plugin("omg-harness-import"))
        if error:
            return Response({"error": error, "items": [], "ignored": [], "checked": 0})
        return Response(preview(config))

    def post(self, request):
        from plugin.registry import registry

        from .part_setup import omg_part_config
        from .series_share import apply
        if not (request.user.is_superuser or request.user.has_perm("part.change_part")):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        items = request.data.get("items") or []
        if not isinstance(items, list) or not items:
            return Response({"detail": "Tick at least one series to add."}, status=status.HTTP_400_BAD_REQUEST)
        config, error = omg_part_config(registry.get_plugin("omg-harness-import"))
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        return Response(apply(config, items))


class DismissedView(APIView):
    """
    Suggestions a person said don't fit (dismissed.py - kept in OMG).
    POST /plugin/omg-harness-import/dismissed/ {"kind": "relate", "rows": [{part, other}]}
                                             or {"kind": "series", "rows": [{part, value}]}   - "Not a match"
                                             or {"restore": [id]}                             - offer it again
                                             or {"unlink": [{part, other}]}                   - a linked pair
                                                removed (Recently linked): Not a match from then on
    Needs permission to change parts.
    """
    permission_classes = [IsAuthenticated]

    def post(self, request):
        from .dismissed import RELATE, SERIES, ignore, restore
        if not (request.user.is_superuser or request.user.has_perm("part.change_part")):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        if "unlink" in request.data:
            from .auto_link import unlink
            rows = request.data.get("unlink")
            if not isinstance(rows, list):
                return Response({"detail": "unlink must be a list."}, status=status.HTTP_400_BAD_REQUEST)
            gone = 0
            for row in rows:
                try:
                    gone += unlink(int(row["part"]), int(row["other"]))
                except (KeyError, TypeError, ValueError):
                    continue
            return Response({"unlinked": gone})
        if "restore" in request.data:
            ids = request.data.get("restore")
            if not isinstance(ids, list):
                return Response({"detail": "restore must be a list."}, status=status.HTTP_400_BAD_REQUEST)
            try:
                return Response({"restored": restore(ids)})
            except ValueError as exc:
                return Response({"detail": str(exc)}, status=status.HTTP_502_BAD_GATEWAY)
        kind = request.data.get("kind")
        rows = request.data.get("rows")
        if kind not in (RELATE, SERIES) or not isinstance(rows, list) or not rows:
            return Response({"detail": "Say what to ignore."}, status=status.HTTP_400_BAD_REQUEST)
        try:
            return Response({"ignored": ignore(kind, rows, request.user)})
        except ValueError as exc:
            return Response({"detail": str(exc)}, status=status.HTTP_502_BAD_GATEWAY)



class FitUpgradeView(APIView):
    """
    The OMG Parts widget's "Fits upgrade" step (fit_upgrade.py) - the one-off move to Fits rows and Rear / Features.
    GET  /plugin/omg-harness-import/fit-upgrade/ - OMG's plan, part by part. Writes nothing.
    POST /plugin/omg-harness-import/fit-upgrade/ {"pks": [part pk]} - write the ticked parts' plan. Needs permission
         to change parts.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from .fit_upgrade import preview
        return Response(preview())

    def post(self, request):
        from plugin.registry import registry

        from .fit_upgrade import apply
        from .part_setup import omg_part_config
        if not (request.user.is_superuser or request.user.has_perm("part.change_part")):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        pks = request.data.get("pks")
        if not isinstance(pks, list) or not pks:
            return Response({"detail": "Tick at least one part."}, status=status.HTTP_400_BAD_REQUEST)
        config, error = omg_part_config(registry.get_plugin("omg-harness-import"))
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        return Response(apply(config, pks))


class HousingFamiliesView(APIView):
    """
    The OMG Parts widget's "Housing families" step (housing_families.py) - InvenTree templates and variants.
    GET  /plugin/omg-harness-import/housing-families/ - the families with something to do. Writes nothing.
    POST /plugin/omg-harness-import/housing-families/ {"families": [{base, move: [pk], copy: [[pk, role]]}]} - make
         the ticked ones. Needs permission to change parts.
    """
    permission_classes = [IsAuthenticated]

    def _config(self):
        from plugin.registry import registry

        from .part_setup import omg_part_config
        return omg_part_config(registry.get_plugin("omg-harness-import"))

    def get(self, request):
        from .housing_families import preview
        config, error = self._config()
        if error:
            return Response({"error": error, "families": []})
        return Response(preview(config))

    def post(self, request):
        from .housing_families import apply
        if not (request.user.is_superuser or request.user.has_perm("part.change_part")):
            return Response({"detail": "You don't have permission to change parts."}, status=status.HTTP_403_FORBIDDEN)
        families = request.data.get("families")
        if not isinstance(families, list) or not families:
            return Response({"detail": "Tick at least one family."}, status=status.HTTP_400_BAD_REQUEST)
        config, error = self._config()
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        return Response(apply(config, families))

class DataCheckView(APIView):
    """
    GET /plugin/omg-harness-import/data-check/[?refresh=1][&part=<pk>]
    OMG's Part Data Check (OMG's components/data_check.py) - the "Needs
    setup" tab of the OMG Parts widget, and the problems shown on a part's
    OMG Part Setup panel. OMG keeps the last run and checks again in the
    background on refresh=1 (it reads every part from InvenTree, so never
    while this request waits); poll until "running" is false.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from .part_setup import omg_call
        params = {k: request.query_params[k] for k in ("refresh", "part") if request.query_params.get(k)}
        data, error = omg_call("get", "/api/parts/data-check/", params=params)
        if error:
            return Response({"report": None, "running": False, "checked_at": None, "error": error})
        return Response(data)


class PendingPartsView(APIView):
    """
    GET  /plugin/omg-harness-import/pending-parts/ - the "Mouser Import -
         Pending Parts" dashboard item's list (pending_parts.pending_state).
    POST /plugin/omg-harness-import/pending-parts/ {"ids": [...]} - import
         them into the pending category (pending_parts.import_pending).
         Needs permission to add parts.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from plugin.registry import registry
        from .pending_parts import pending_state
        return Response(pending_state(registry.get_plugin("omg-harness-import")))

    def post(self, request):
        from plugin.registry import registry
        from .pending_parts import import_pending, pending_state
        if not (request.user.is_superuser or request.user.has_perm("part.add_part")):
            return Response({"detail": "You don't have permission to add parts."}, status=status.HTTP_403_FORBIDDEN)
        ids = request.data.get("ids") or []
        if not isinstance(ids, list) or not ids:
            return Response({"detail": "Pick at least one pending part."}, status=status.HTTP_400_BAD_REQUEST)
        plugin = registry.get_plugin("omg-harness-import")
        try:
            result = import_pending(plugin, ids, request.user)
        except ValueError as exc:
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        return Response({**result, "state": pending_state(plugin)})


# ---------------------------------------------------------------------
# Harness BOM import/update — search a harness, then import
# ---------------------------------------------------------------------

class HarnessSearchProxyView(APIView):
    """
    GET /plugin/omg-harness-import/harness-search/?q=R1300G

    Proxies to OMG's harness search endpoint (see
    omg/harness_addon/harness_search_view.py). Uses the requesting
    InvenTree user's own OMG credentials if they have a personal
    OmgUserCredential set (see omg_credentials.py) — so different
    InvenTree users searching harnesses see whatever OMG's own
    company-scoping shows THEM, not one shared service account's view —
    falling back to the plugin-wide setting otherwise.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        query = request.query_params.get("q", "").strip()

        from plugin.registry import registry
        plugin = registry.get_plugin("omg-harness-import")
        omg_base_url, omg_token = get_omg_credentials(request.user, plugin=plugin)

        if not omg_base_url or not omg_token:
            return Response({"results": [], "error": "OMG Harness credentials aren't configured — set them in plugin settings, or ask an admin to set up your personal OMG credential."})
        if len(query) < 2:
            return Response({"results": [], "error": None})

        try:
            resp = requests.get(
                f"{omg_base_url.rstrip('/')}/api/harness-search/",
                params={"q": query, "limit": 15},
                headers={"Authorization": f"Token {omg_token}"},
                timeout=10,
            )
            resp.raise_for_status()
            return Response({"results": resp.json().get("results", []), "error": None})
        except requests.RequestException as exc:
            return Response({"results": [], "error": f"Could not reach OMG Harness: {exc}"})


class HarnessImportView(APIView):
    """
    POST /plugin/omg-harness-import/import-harness/
    body: {"harness_part_number": "HARN-CAT-R1300G-001", "category_pk": 5}

    The main workflow: creates the harness's own InvenTree part if it
    doesn't exist yet (using OMG's harness description — see
    harness_import.py's module docstring point 6 for why this is safe to
    auto-create, unlike sub-components), pulls the harness's BOM from OMG
    (connectors with contact counts worked out, aggregated wire lengths),
    creates/updates BomItems, and pushes connector/wire-specific flags
    back to OMG afterward — see harness_import.py and reconciliation.py.
    category_pk is optional — only used if the harness part needs
    creating; ignored on an update where it already exists.

    Also serves as the "update" action — re-running this after design
    changes in OMG is the intended way to keep things in sync.

    Runs in InvenTree's BACKGROUND WORKER, not in this request: a big
    harness took longer than the web server's request timeout and was
    killed half way (the panel showed a 500). This creates a
    HarnessImportJob, offloads harness_import_job.run_harness_import_job,
    and returns 202 {"job_id", "status"} at once. Poll
    GET import-harness/jobs/<job_id>/ (HarnessImportJobView) for the
    result. If the worker isn't running, InvenTree runs the job inside
    this request instead and it's already finished when this returns.

    Uses the requesting InvenTree user's own OMG credentials if they
    have a personal OmgUserCredential set (see omg_credentials.py),
    falling back to the plugin-wide setting otherwise — same as
    HarnessSearchProxyView. Credentials are checked here too, so a
    missing setup fails at once instead of after queueing.
    """
    permission_classes = [IsAuthenticated]

    def post(self, request):
        serializer = HarnessImportRequestSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        from plugin.registry import registry
        plugin = registry.get_plugin("omg-harness-import")
        omg_base_url, omg_token = get_omg_credentials(request.user, plugin=plugin)
        if not omg_base_url or not omg_token:
            return Response(
                {"detail": "OMG Harness credentials aren't configured — set them in plugin settings, or ask an admin to set up your personal OMG credential."},
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        job = HarnessImportJob.objects.create(
            harness_part_number=serializer.validated_data["harness_part_number"],
            category_pk=serializer.validated_data.get("category_pk"),
            target_part_pk=serializer.validated_data.get("target_part_pk"),
            user=request.user,
        )

        from InvenTree.tasks import offload_task
        from .harness_import_job import TASK_PATH
        try:
            # check_duplicates=False: every job id is unique anyway, and two
            # people syncing the same harness should each get their own job.
            offloaded = offload_task(TASK_PATH, job.pk, check_duplicates=False)
        except Exception as exc:   # only reachable when it ran synchronously and blew up
            offloaded = False
            job.refresh_from_db()
            if job.status != HarnessImportJob.Status.FAILED:
                job.status, job.error = HarnessImportJob.Status.FAILED, f"Could not run the import: {exc}"
                job.save(update_fields=["status", "error"])
        if offloaded is False:
            job.refresh_from_db()
            if job.status == HarnessImportJob.Status.QUEUED:
                job.status = HarnessImportJob.Status.FAILED
                job.error = "Could not queue the import on InvenTree's background worker - check that the worker is running."
                job.save(update_fields=["status", "error"])

        job.refresh_from_db()
        return Response(_job_payload(job), status=status.HTTP_202_ACCEPTED)


def _job_payload(job):
    """
    What the panels poll for. When done, "batch" is the same
    ImportBatchSerializer data the old synchronous endpoint returned,
    plus reconciliation_pushed - so the panels' result handling is unchanged.
    """
    data = {
        "job_id": job.pk,
        "status": job.status,
        "progress": job.progress,
        "error": job.error,
        "created_at": job.created_at,
        "finished_at": job.finished_at,
        "batch": None,
    }
    if job.status == HarnessImportJob.Status.DONE and job.batch_id:
        batch = ImportBatchSerializer(job.batch).data
        batch["reconciliation_pushed"] = job.reconciliation_pushed
        data["batch"] = batch
    return data


class HarnessImportJobView(APIView):
    """
    GET /plugin/omg-harness-import/import-harness/jobs/<job_id>/

    Status of one background harness import (see HarnessImportView):
    {"job_id", "status": queued|running|done|failed, "progress", "error",
    "batch"}. Only the user who started it, or staff, can read it.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request, job_id):
        job = HarnessImportJob.objects.filter(pk=job_id).select_related("batch").first()
        if job is None or (job.user_id != request.user.pk and not request.user.is_staff):
            return Response({"detail": "Import job not found."}, status=status.HTTP_404_NOT_FOUND)
        return Response(_job_payload(job))


# Mouser search/create lives in InvenTree's own "Import Part" wizard (Parts ->
# Add Parts -> Import from Supplier), provided by the Mouser Integration plugin
# (inventree-mouser). OMG's parameters reach it through this plugin's
# mouser_import_parameters hook (core.py).


class CredentialStatusView(APIView):
    """
    GET /plugin/omg-harness-import/credential-status/

    Reports whether each credential is actually configured (non-empty)
    — nothing about the value itself, just a boolean. Exists because
    InvenTree's own Plugin Settings page masks every "protected"
    setting identically whether it holds a real value or is
    genuinely empty (confirmed directly: clearing OMG_HARNESS_API_TOKEN
    to blank and reloading that page shows the exact same masked
    placeholder as when a real token is set) — so the settings page
    itself cannot answer "did this actually get configured?" at all.

    This sidesteps that entirely by not going through InvenTree's
    settings-display API in the first place: it's a small view this
    plugin defines itself, reading the real, unmasked value
    server-side via get_setting(), same as anywhere else in this file.
    Only ever returns True/False per key — the actual credential
    values themselves are never included in this response.
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from plugin.registry import registry
        plugin = registry.get_plugin("omg-harness-import")

        def is_set(key):
            return bool((plugin.get_setting(key) if plugin else "") or "")

        return Response({
            "omg_harness_api_url": is_set("OMG_HARNESS_API_URL"),
            "omg_inventree_user_token": is_set("OMG_HARNESS_API_TOKEN"),
            "inventree_webhook_token": is_set("OMG_INBOUND_WEBHOOK_TOKEN"),
            # the Search API key of the Mouser Integration plugin (inventree-mouser)
            "mouser_api_key": mouser_search_key_set(),
            # The wire gauge fill-in (gauge_autofill.py) only runs when
            # InvenTree's event integration is on AND the background worker
            # is running - otherwise it silently does nothing.
            "event_integration": _event_integration_enabled(),
            "background_worker": _worker_running(),
        })


def _event_integration_enabled():
    """InvenTree's 'Enable event integration' plugin setting (None if it can't be read)."""
    try:
        from common.settings import get_global_setting
        return bool(get_global_setting("ENABLE_PLUGINS_EVENTS"))
    except Exception:
        return None


def _worker_running():
    """Whether InvenTree's background worker has checked in recently (None if unknown)."""
    try:
        from InvenTree.status import is_worker_running
        return bool(is_worker_running())
    except Exception:
        return None


from .sales_order_export import SalesOrderPartsListExportView
from .part_setup import CavitySetupView, CorsaReviewView, ListOptionView, PartSetupView
from .accessory_setup import AccessorySetupView

class OmgSyncView(APIView):
    """
    Parts changed in InvenTree that OMG hasn't heard about yet (models.OmgSyncPending, omg_refresh.py):
      GET  /plugin/omg-harness-import/omg-sync/[?part=<pk>]   the flags (all, or one part's)
      POST /plugin/omg-harness-import/omg-sync/ {parts: [pk]} report them to OMG again (all when no parts)
    """
    permission_classes = [IsAuthenticated]

    def get(self, request):
        from .models import OmgSyncPending
        rows = OmgSyncPending.objects.select_related("part").order_by("first_failed")
        if request.query_params.get("part"):
            rows = rows.filter(part_id=request.query_params["part"])
        return Response({"pending": [{"part": r.part_id, "name": r.part.name, "ipn": r.part.IPN, "error": r.error,
                                      "unchecked": r.unchecked, "attempts": r.attempts,
                                      "since": r.first_failed, "last_attempt": r.last_attempt} for r in rows]})

    def post(self, request):
        from .omg_refresh import retry_pending
        parts = request.data.get("parts")
        sent, waiting = retry_pending([int(p) for p in parts] if parts else None)
        return Response({"sent": sent, "waiting": waiting})


urlpatterns = [
    path("omg-sync/", OmgSyncView.as_view(), name="omg-sync"),
    path("import/", ImportView.as_view(), name="omg-import"),
    path("unresolved/", UnresolvedQueueView.as_view(), name="omg-unresolved"),
    path("unresolved/<int:item_id>/resolve/", ResolveItemView.as_view(), name="omg-resolve-item"),
    path("sales-order/<int:order_id>/parts-list-xlsx/", SalesOrderPartsListExportView.as_view(), name="omg-so-parts-xlsx"),
    path("batches/latest/", LatestBatchForPartView.as_view(), name="omg-batch-latest"),
    path("work-on-url/", WorkOnInOmgUrlView.as_view(), name="omg-work-on-url"),
    path("batches/<int:batch_id>/", BatchDetailView.as_view(), name="omg-batch-detail"),
    path("pending-parts/", PendingPartsView.as_view(), name="omg-pending-parts"),
    path("data-check/", DataCheckView.as_view(), name="omg-data-check"),
    path("relate-series/", RelateSeriesView.as_view(), name="omg-relate-series"),
    path("links-status/", LinksStatusView.as_view(), name="omg-links-status"),
    path("link-batches/", LinkBatchesView.as_view(), name="omg-link-batches"),
    path("series-share/", SeriesShareView.as_view(), name="omg-series-share"),
    path("fit-upgrade/", FitUpgradeView.as_view(), name="omg-fit-upgrade"),
    path("housing-families/", HousingFamiliesView.as_view(), name="omg-housing-families"),
    path("dismissed/", DismissedView.as_view(), name="omg-dismissed"),
    path("bulk-fill/", BulkFillView.as_view(), name="omg-bulk-fill"),
    path("harness-search/", HarnessSearchProxyView.as_view(), name="omg-harness-search"),
    path("import-harness/", HarnessImportView.as_view(), name="omg-import-harness"),
    path("import-harness/jobs/<int:job_id>/", HarnessImportJobView.as_view(), name="omg-import-harness-job"),
    path("credential-status/", CredentialStatusView.as_view(), name="omg-credential-status"),
    # Part Setup / Cavities panels (part_setup.py)
    path("part-setup/<int:pk>/", PartSetupView.as_view(), name="omg-part-setup"),
    path("list-option/", ListOptionView.as_view(), name="omg-list-option"),
    path("corsa-review/<int:pk>/", CorsaReviewView.as_view(), name="omg-corsa-review"),
    path("cavity-setup/<int:pk>/", CavitySetupView.as_view(), name="omg-cavity-setup"),
    path("accessory-setup/<int:pk>/", AccessorySetupView.as_view(), name="omg-accessory-setup"),
]
