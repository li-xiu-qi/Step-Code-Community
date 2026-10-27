import { t } from '../i18n.js';
import type { SkillActivationReport } from '../session/skillActivationReport.js';

function localTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatSkillUsageReport(report: SkillActivationReport): string {
  const scope = report.scope === 'global' ? t('app.skillUsage.scope.global') : t('app.skillUsage.scope.cwd');
  if (report.skills.length === 0) return t('app.skillUsage.none', { scope });
  const nameWidth = Math.max(18, ...report.skills.map((r) => r.name.length));
  const lines = [
    t('app.skillUsage.header', { scope }),
    t('app.skillUsage.times', { generatedAt: localTime(report.generatedAt), dataThrough: report.dataThrough === null ? '—' : localTime(report.dataThrough) }),
    '',
    [
      'Skill'.padEnd(nameWidth),
      '总数'.padStart(6),
      '近30天'.padStart(7),
      '近90天'.padStart(7),
      '主会话'.padStart(7),
      '子Agent'.padStart(8),
      '最近激活'.padStart(17),
      '当前清单',
    ].join(' '),
  ];
  for (const row of report.skills) {
    lines.push([
      row.name.padEnd(nameWidth),
      String(row.total).padStart(6),
      String(row.last30d).padStart(7),
      String(row.last90d).padStart(7),
      String(row.main).padStart(7),
      String(row.subagent).padStart(8),
      localTime(row.lastActivatedAt).padStart(17),
      row.listing,
    ].join(' '));
  }
  if (report.noActivationRecord.length > 0) {
    lines.push('', t('app.skillUsage.noRecord', { count: String(report.noActivationRecord.length) }));
  }
  return lines.join('\n');
}
