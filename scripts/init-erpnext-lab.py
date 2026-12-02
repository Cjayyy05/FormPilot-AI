import json
import os
import frappe


def run():
    op_pass = os.environ.get("FP_ERPNEXT_OPERATOR")
    rd_pass = os.environ.get("FP_ERPNEXT_READER")
    if not op_pass or not rd_pass:
        raise RuntimeError("Missing FP_ERPNEXT_OPERATOR or FP_ERPNEXT_READER")

    frappe.init(site="frontend")
    frappe.connect()
    try:
        # 1. Mark setup complete & set synthetic tenant/company cleanly (no emails, no telemetry)
        if not frappe.db.exists("Company", "FormPilot ERPNext Lab"):
            from erpnext.setup.setup_wizard.setup_wizard import setup_complete
            setup_complete(frappe._dict({
                "currency": "MYR",
                "full_name": "FormPilot Admin",
                "email": "admin@example.invalid",
                "company_name": "FormPilot ERPNext Lab",
                "company_abbr": "FPEL",
                "country": "Malaysia",
                "timezone": "Asia/Kuala_Lumpur",
                "language": "en",
                "fy_start_date": "2026-01-01",
                "fy_end_date": "2026-12-31",
                "chart_of_accounts": "Standard",
                "enable_telemetry": 0,
            }))

        frappe.db.set_single_value("System Settings", "enable_telemetry", 0)
        frappe.db.set_single_value("System Settings", "setup_complete", 1)
        frappe.db.set_single_value("Website Settings", "app_name", "FormPilot ERPNext Lab")

        # Disable all outgoing email accounts if any
        for name in frappe.get_all("Email Account", pluck="name"):
            frappe.db.set_value("Email Account", name, "enable_outgoing", 0)

        # 2. Ensure two strict least-privilege custom roles for Support Issue
        def ensure_role(role_name, can_write):
            if not frappe.db.exists("Role", role_name):
                r = frappe.get_doc({
                    "doctype": "Role",
                    "role_name": role_name,
                    "desk_access": 1,
                })
                r.insert(ignore_permissions=True)
            # Configure Custom DocPerm for Issue cleanly (idempotent)
            existing = frappe.get_all(
                "Custom DocPerm",
                filters={"parent": "Issue", "role": role_name, "permlevel": 0},
                pluck="name",
            )
            if existing:
                doc = frappe.get_doc("Custom DocPerm", existing[0])
            else:
                doc = frappe.get_doc({
                    "doctype": "Custom DocPerm",
                    "parent": "Issue",
                    "parenttype": "DocType",
                    "parentfield": "permissions",
                    "role": role_name,
                    "permlevel": 0,
                })
            doc.read = 1
            doc.select = 1
            doc.create = 1 if can_write else 0
            doc.write = 1 if can_write else 0
            doc.delete = 0
            doc.submit = 0
            doc.cancel = 0
            doc.export = 0
            doc.email = 0
            doc.save(ignore_permissions=True)

            # Also grant read-only access to Issue Priority, Issue Type, and Support Settings so Desk Issue opens cleanly
            for ref_dt in ["Issue Priority", "Issue Type", "Support Settings"]:
                ex_ref = frappe.get_all(
                    "Custom DocPerm",
                    filters={"parent": ref_dt, "role": role_name, "permlevel": 0},
                    pluck="name",
                )
                if not ex_ref:
                    ref_perm = frappe.get_doc({
                        "doctype": "Custom DocPerm",
                        "parent": ref_dt,
                        "parenttype": "DocType",
                        "parentfield": "permissions",
                        "role": role_name,
                        "permlevel": 0,
                        "read": 1,
                        "select": 1,
                    })
                    ref_perm.insert(ignore_permissions=True)

        ensure_role("FP Issue Operator", can_write=True)
        ensure_role("FP Issue Reader", can_write=False)

        # Ensure standard Issue Priorities exist
        for prio in ["Low", "Medium", "High"]:
            if not frappe.db.exists("Issue Priority", prio):
                frappe.get_doc({"doctype": "Issue Priority", "name": prio}).insert(ignore_permissions=True)

        def ensure_user(email, first_name, role_name, password):
            if frappe.db.exists("User", email):
                u = frappe.get_doc("User", email)
            else:
                u = frappe.get_doc({
                    "doctype": "User",
                    "email": email,
                    "first_name": first_name,
                    "last_name": "FormPilot",
                    "enabled": 1,
                    "send_welcome_email": 0,
                    "user_type": "System User",
                })
                u.insert(ignore_permissions=True)
            u.first_name = first_name
            u.roles = []
            u.append("roles", {"role": role_name})
            u.save(ignore_permissions=True)
            frappe.utils.password.update_password(email, password)
            return u.name

        op_user = ensure_user("fp-erp-operator@example.invalid", "ErpOp", "FP Issue Operator", op_pass)
        rd_user = ensure_user("fp-erp-reader@example.invalid", "ErpRead", "FP Issue Reader", rd_pass)

        # 3. Seed ONE pre-existing synthetic Issue (idempotent by subject)
        seed_subject = "FP-ERP-SEED-01 Thermal Sensor Calibration"
        existing_seed = frappe.get_all("Issue", filters={"subject": seed_subject}, pluck="name")
        if existing_seed:
            seed_id = existing_seed[0]
        else:
            issue = frappe.get_doc({
                "doctype": "Issue",
                "subject": seed_subject,
                "status": "Open",
                "priority": "Medium",
                "raised_by": "seed.support@example.invalid",
                "description": "Pre-existing synthetic lab seed issue for independent read-only verification.",
            })
            issue.insert(ignore_permissions=True)
            seed_id = issue.name

        # 4. Also check if ERPNext Web Form for Issue exists & inspect its fields
        web_forms = frappe.get_all("Web Form", fields=["name", "route", "doc_type", "published"])

        frappe.db.commit()
        print(json.dumps({
            "ok": True,
            "tenant": "FormPilot ERPNext Lab",
            "operatorUser": op_user,
            "readerUser": rd_user,
            "seedId": seed_id,
            "seedSubject": seed_subject,
            "webForms": web_forms,
        }, indent=2))
    finally:
        frappe.destroy()


if __name__ == "__main__":
    run()
