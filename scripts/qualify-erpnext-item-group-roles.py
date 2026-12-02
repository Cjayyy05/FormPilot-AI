"""Grant only synthetic Item Group permissions in the existing isolated frontend site."""

import json

import frappe
from frappe.permissions import get_role_permissions, setup_custom_perms


DOCTYPE = "Item Group"
ROLES = {
    "fp-erp-operator@example.invalid": ("FP Item Group Operator", 1),
    "fp-erp-reader@example.invalid": ("FP Item Group Reader", 0),
}
RIGHTS = (
    "read", "select", "create", "write", "delete", "submit", "cancel", "amend",
    "print", "email", "report", "export", "import", "share",
)


def existing_permissions():
    return sorted(
        tuple(getattr(row, field, 0) or 0 for field in ("role", "permlevel", "if_owner", *RIGHTS))
        for row in frappe.get_meta(DOCTYPE, cached=False).permissions
        if row.role not in {role for role, _ in ROLES.values()}
    )


frappe.init(site="frontend")
frappe.connect()
try:
    frappe.set_user("Administrator")
    original = existing_permissions()
    group_count = frappe.db.count(DOCTYPE)
    issue_count = frappe.db.count("Issue")
    original_effective = {user: get_role_permissions(frappe.get_meta(DOCTYPE, cached=False), user=user) for user in ROLES}
    setup_custom_perms(DOCTYPE)
    evidence = {}
    for user, (role, creates) in ROLES.items():
        doc = frappe.get_doc("User", user)
        assert frappe.db.get_value("User", user, "enabled")
        if not frappe.db.exists("Role", role):
            frappe.get_doc({"doctype": "Role", "role_name": role, "desk_access": 1}).insert()
        filters = {"parent": DOCTYPE, "role": role, "permlevel": 0}
        name = frappe.db.exists("Custom DocPerm", filters)
        grant = frappe.get_doc("Custom DocPerm", name) if name else frappe.get_doc(
            {"doctype": "Custom DocPerm", "parenttype": "DocType", "parentfield": "permissions", **filters}
        )
        grant.update({**dict.fromkeys(RIGHTS, 0), "read": 1, "select": 1, "create": creates})
        grant.save()
        if role not in {row.role for row in doc.roles}:
            doc.append("roles", {"role": role})
            doc.save()
        frappe.clear_cache(user=user)
        frappe.clear_cache(doctype=DOCTYPE)
        perms = get_role_permissions(frappe.get_meta(DOCTYPE, cached=False), user=user)
        actual = {right: bool(perms.get(right)) for right in RIGHTS}
        assert actual["read"] and actual["create"] == bool(creates), actual
        assert not any(actual[key] for key in ("write", "delete", "submit", "cancel", "amend")), actual
        assert not any(actual[key] and not original_effective[user].get(key) for key in RIGHTS if key not in {"read", "select", "create"}), actual
        evidence[user] = {"role": role, "effective_item_group_permissions": actual}
    assert original == existing_permissions(), "Existing permission rules changed."
    assert group_count == frappe.db.count(DOCTYPE) and issue_count == frappe.db.count("Issue")
    frappe.db.commit()
    print(json.dumps({"item_groups": group_count, "issues": issue_count, "principals": evidence}, indent=2))
except Exception:
    frappe.db.rollback()
    raise
finally:
    frappe.destroy()
