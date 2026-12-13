// MULTI-BRANCH READ-ONLY — Stufe 4: Sitzung der Nur-Lesen-Ansicht (nur im Speicher).
import { authService, type Session } from '@/core/auth/auth';
import { canonicalRole } from '@/core/models/types';

/** Eine Nur-Lesen-Sitzung aus der Filialdatenbank: der Owner (ADMIN) dieser Filiale, sonst der erste aktive Benutzer. */
export async function sitzungAufbauen(): Promise<void> {
  const { getDatabase } = await import('@/core/db/database');
  const db = getDatabase();
  const r = db.exec(
    `SELECT u.id, u.email, u.name, ub.branch_id, ub.role, b.name, b.country, b.currency
       FROM user_branches ub
       JOIN users u ON u.id = ub.user_id AND u.active = 1
       JOIN branches b ON b.id = ub.branch_id AND b.active = 1
      ORDER BY CASE WHEN ub.role IN ('ADMIN','owner') THEN 0 ELSE 1 END, ub.is_default DESC
      LIMIT 1`,
  );
  const v = r[0]?.values?.[0];
  if (!v) throw new Error('The branch database has no active user.');
  const s: Session = {
    userId: String(v[0]),
    branchId: String(v[3]),
    role: canonicalRole(String(v[4])),
    token: 'filialansicht',
    user: { id: String(v[0]), email: String(v[1] ?? ''), name: String(v[2] ?? v[1] ?? '') },
    branch: { id: String(v[3]), name: String(v[5] ?? ''), country: String(v[6] ?? 'BH'), currency: String(v[7] ?? 'BHD') },
  };
  authService.installReadOnlySession(s);
}
