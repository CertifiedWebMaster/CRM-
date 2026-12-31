# Renova CRM Firestore Security Specification

## 1. Roles & Protected Administrator
- **Main Administrator (`floridaroofconsultants@gmail.com`)**: Primary owner with full system access. Protected against demotion, suspension, deactivation, and deletion by any other account. **Only `floridaroofconsultants@gmail.com` may permanently delete employee accounts or lead records**, enforced in `firestore.rules`, server API routes (`/api/employees/:uid`, `/api/leads/:leadId`), and the UI.
- **Admin (`admin`)**: Full operational visibility, employee approval/role management (excluding modifying the Main Administrator or deleting staff/leads), system settings, reports, financial adjustments, and read-only access to immutable audit logs.
- **Manager (`manager`)**: Company-wide visibility across employees, leads, appointments, calls, jobs, and reports. Can assign/reassign leads, update statuses, and record audited financial adjustments. Cannot delete staff or leads, cannot modify administrators, and cannot escalate roles.
- **Sales Representative (`sales_rep`)**: Can create leads, view and progress assigned leads through the 13-stage pipeline, schedule appointments, and create/track their own deals and estimates. Cannot modify financial totals on existing jobs/estimates, delete staff/leads, or access admin settings.
- **Appointment Setter (`appointment_setter`)**: Default role for all new Google sign-ins (starting in `pending_approval`). Once approved, can create leads, manage assigned leads within stages 1–5 and 13, add notes, and schedule appointments. Blocked from financial collections (`estimates`, `jobs`, `financialAdjustments`), reports, team management, and deletions.

## 2. Data Invariants
1. **Strict Identity & Role Isolation**: A user can only create their own `/users/{userId}` document with `role == 'appointment_setter'`, `accountStatus == 'pending_approval'`, and `suspended == false`, unless their verified Google email matches `floridaroofconsultants@gmail.com`. Users cannot escalate their own role or approve themselves.
2. **Parent-Gated Contacts**: A contact in `/lists/{listId}/contacts/{contactId}` cannot be read or written unless the parent `/lists/{listId}` exists and the caller is an active admin/manager, the list creator, or listed in `assignedTo`.
3. **Role-Scoped Records**: Non-manager active members may only access their assigned or owned records (`agentId == request.auth.uid`, `assignedTo`, or `uploadedBy == request.auth.uid`). Setters have no access to financial collections (`estimates`, `jobs`, `financialAdjustments`).
4. **Structured 13-Stage Pipeline & Immutable History**: Every stage transition is recorded in `/leads/{leadId}/stageHistory/{historyId}` (append-only; updates and deletes denied). Appointment setters may only transition leads among stages 1–5 and 13.
5. **Audited Financial Adjustments & Audit Logs**: `/financialAdjustments/{adjustmentId}` is append-only and restricted to active admins and managers. `/auditLogs/{logId}` is append-only for active users (or self-signup events) and readable exclusively by active admins.
6. **Strict Keys, Types & Sizes**: Documents validate allowed keys, string lengths, array bounds, safe document IDs, and `request.time` timestamps (`createdAt` immutable after create).
7. **Main-Admin-Only Permanent Deletion**: `allow delete` on `/users/{userId}` and `/leads/{leadId}` requires a verified `floridaroofconsultants@gmail.com` token and prevents deletion of the main administrator profile.

## 3. Adversarial Test Matrix
1. **Role Self-Escalation**: New user creating `/users/{uid}` with `role: 'admin'` or `accountStatus: 'active'`. -> DENIED.
2. **Unverified Admin Email Spoof**: Request with `email: 'floridaroofconsultants@gmail.com'` and `email_verified: false`. -> DENIED.
3. **Cross-User PII Read**: Non-manager requesting `get` or `list` on `/users/{otherUid}`. -> DENIED.
4. **Non-Main-Admin Deletion**: Promoted admin or manager calling `DELETE` on `/users/{uid}` or `/leads/{leadId}`. -> DENIED.
5. **Main Admin Protection**: Any user attempting to demote, suspend, deactivate, or delete `floridaroofconsultants@gmail.com`. -> DENIED.
6. **Setter Financial Access**: Appointment setter attempting to read/write `/estimates`, `/jobs`, or `/financialAdjustments`. -> DENIED.
7. **Setter Pipeline Overstep**: Appointment setter attempting to advance a lead to stage 6–12 (closing/production). -> DENIED.
8. **Sales Rep Financial Tampering**: Sales rep attempting to alter revenue/commission totals on an existing job or estimate. -> DENIED.
9. **Manager Role Escalation**: Manager attempting to change an employee's role to `admin` or modify an existing `admin`. -> DENIED.
10. **Audit Log Tampering**: Any user attempting to update or delete a record in `/auditLogs/{logId}`. -> DENIED.
11. **Stage History Tampering**: Any user attempting to update or delete `/leads/{leadId}/stageHistory/{historyId}`. -> DENIED.
12. **Pending/Deactivated Access**: Pending or deactivated employee attempting to read CRM collections or call protected APIs. -> DENIED.
