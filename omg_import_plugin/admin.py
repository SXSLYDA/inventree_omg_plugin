"""
InvenTree's AppMixin registers this plugin as a real Django app, so a
normal admin.py here gets picked up the standard way — no special plugin
admin API needed. (A real app, but without migrations - see models.py.)

Nothing to register here for cavity layout / component type / blank /
contact — those all live as standard InvenTree Part Parameters and
Related Parts now (see inventree_native_lookup.py), managed from each
Part's own detail page in InvenTree's normal UI, not from a plugin-
specific admin screen.
"""

from django.contrib import admin

from .models import (
    HarnessImportJob,
    ImportBatch,
    OmgDismissed,
    OmgOutbox,
    OmgSyncPending,
    OmgUserCredential,
    UnresolvedImportItem,
)


@admin.register(ImportBatch)
class ImportBatchAdmin(admin.ModelAdmin):
    list_display = ["root_part_number", "created_at", "total_items", "matched_items", "flagged_items"]
    readonly_fields = ["created_at", "completed_at"]


@admin.register(UnresolvedImportItem)
class UnresolvedImportItemAdmin(admin.ModelAdmin):
    list_display = ["part_number", "reason", "omg_object_type", "omg_object_id", "resolution", "created_at"]
    list_filter = ["reason", "resolution", "omg_object_type"]
    search_fields = ["part_number", "notes"]


@admin.register(OmgUserCredential)
class OmgUserCredentialAdmin(admin.ModelAdmin):
    """
    Only reachable by staff/admin users at all, since that's how Django
    admin already works — no extra permission code needed to satisfy
    "only an InvenTree admin can set this."
    """
    list_display = ["user", "has_token", "omg_base_url_override", "updated_at"]
    search_fields = ["user__username", "user__email"]
    autocomplete_fields = ["user"]

    def has_token(self, obj):
        return bool(obj.omg_api_token)
    has_token.boolean = True
    has_token.short_description = "Token set?"


@admin.register(HarnessImportJob)
class HarnessImportJobAdmin(admin.ModelAdmin):
    """Background harness imports - see harness_import_job.py. Read-only: the worker owns these."""
    list_display = ["harness_part_number", "status", "user", "created_at", "finished_at"]
    list_filter = ["status"]
    search_fields = ["harness_part_number", "error"]
    readonly_fields = [f.name for f in HarnessImportJob._meta.fields]


# Every model here needs an admin: InvenTree's AppMixin re-runs this file on a plugin reload whenever one of the
# plugin's models isn't registered, and then the others fail as "already registered".
@admin.register(OmgSyncPending)
class OmgSyncPendingAdmin(admin.ModelAdmin):
    list_display = ["part", "unchecked", "attempts", "first_failed", "last_attempt", "error"]
    list_filter = ["unchecked"]
    search_fields = ["part__name", "part__IPN", "error"]
    readonly_fields = ["first_failed", "last_attempt"]


@admin.register(OmgDismissed)
class OmgDismissedAdmin(admin.ModelAdmin):
    """Not a match from before 0.6.43 - moved to Waiting for OMG and sent on (dismissed.flush)."""
    list_display = ["kind", "part", "other", "value", "created_by", "created_at"]
    list_filter = ["kind"]
    search_fields = ["part__name", "other__name", "value"]


@admin.register(OmgOutbox)
class OmgOutboxAdmin(admin.ModelAdmin):
    """What's waiting to reach OMG (dismissed.flush) - sent every 5 minutes; stuck ones show OMG's reason."""
    list_display = ["kind", "part", "other", "value", "attempts", "stuck", "last_error", "created_at"]
    list_filter = ["kind", "stuck"]
    search_fields = ["part__name", "other__name", "value", "last_error"]
    actions = ["send_again"]

    @admin.action(description="Send again")
    def send_again(self, request, queryset):
        from .dismissed import flush
        queryset.update(stuck=False, attempts=0)
        sent, waiting = flush()
        self.message_user(request, f"Sent {sent}; {max(waiting, 0)} still waiting.")
