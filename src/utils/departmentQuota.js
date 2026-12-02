/**
 * Shared department validation helpers (Frontend).
 */

const EXTERNAL_CATEGORIES = new Set(['customer', 'supplier', 'external partner', 'other']);

export function normalizePrimaryDepartments(raw) {
  let list = [];
  if (!raw) return list;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      list = Array.isArray(parsed) ? parsed : raw.split(',');
    } catch {
      list = raw.split(',');
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

export function isIgnoredBlankExternalDepartment(department, category = '') {
  const cleanDept = String(department || '').trim();
  const cleanCat = String(category || '').trim().toLowerCase();
  if (!cleanCat || !EXTERNAL_CATEGORIES.has(cleanCat)) {
    return false;
  }
  return !cleanDept || cleanDept.toLowerCase() === 'general';
}

export function getOrgDepartmentBudget(org = {}) {
  const totalPermitted = parseInt(org?.departmentCount ?? org?.department_count ?? 0, 10) || 0;
  const allowedList = normalizePrimaryDepartments(org?.primaryDepartments ?? org?.primary_departments);
  const allowedMap = new Map();
  for (const dept of allowedList) {
    allowedMap.set(dept.toLowerCase(), dept);
  }

  return {
    totalPermitted,
    allowedList,
    allowedMap,
    primaryList: allowedList,
    primaryCount: allowedList.length,
    primarySet: new Set(allowedMap.keys()),
  };
}

export function resolveCanonicalDepartment(rawDept, budgetOrOrg = {}) {
  const clean = String(rawDept || '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return { clean: '', matched: false, canonical: '' };
  }
  const budget =
    budgetOrOrg?.allowedMap instanceof Map ? budgetOrOrg : getOrgDepartmentBudget(budgetOrOrg);
  const canonical = budget.allowedMap.get(clean.toLowerCase());
  if (canonical) {
    return { clean, matched: true, canonical };
  }
  return { clean, matched: false, canonical: clean };
}

export function isDepartmentAllowedForRow(row, org = {}) {
  const budget = org?.allowedMap instanceof Map ? org : getOrgDepartmentBudget(org);
  if (budget.allowedList.length === 0) return true;
  const dept = row?.department;
  const cat = row?.category || '';
  if (isIgnoredBlankExternalDepartment(dept, cat)) return true;
  return resolveCanonicalDepartment(dept, budget).matched;
}

export function evaluateBulkDepartments({
  rows = [],
  org = {},
} = {}) {
  const budget = getOrgDepartmentBudget(org);
  const fileDeptMap = new Map();
  const unknownMap = new Map();

  for (const r of rows) {
    const dept = r?.department;
    const cat = r?.category || '';
    if (isIgnoredBlankExternalDepartment(dept, cat)) continue;

    const clean = String(dept || '').replace(/\s+/g, ' ').trim();
    const key = clean.toLowerCase();
    if (!key) continue;

    if (budget.allowedList.length > 0) {
      const canonical = budget.allowedMap.get(key);
      if (canonical) {
        if (!fileDeptMap.has(key)) fileDeptMap.set(key, canonical);
      } else {
        if (!unknownMap.has(key)) unknownMap.set(key, clean);
        if (!fileDeptMap.has(key)) fileDeptMap.set(key, clean);
      }
    } else if (!fileDeptMap.has(key)) {
      fileDeptMap.set(key, clean);
    }
  }

  const unknownDepts = Array.from(unknownMap.values());
  const fileDeptCount = fileDeptMap.size;

  if (unknownDepts.length > 0) {
    const countNote =
      budget.totalPermitted > 0 && fileDeptCount > budget.totalPermitted
        ? ` Additionally, the file contains ${fileDeptCount} unique departments, exceeding your organisation's total department count (${budget.totalPermitted}).`
        : '';
    const notAllowedText = `Not allowed department(s): ${unknownDepts.join(', ')}.${countNote}`;
    const allowedText = `Allowed departments: ${budget.allowedList.join(', ')}.`;
    return {
      valid: false,
      budget,
      fileDeptCount,
      unknownDepts,
      allowedDepts: budget.allowedList,
      notAllowedText,
      allowedText,
      error: `Upload blocked — ${notAllowedText}\n\n${allowedText}`,
    };
  }

  if (budget.totalPermitted > 0 && fileDeptCount > budget.totalPermitted) {
    const sample = Array.from(fileDeptMap.values()).slice(0, 6).join(', ');
    return {
      valid: false,
      budget,
      fileDeptCount,
      unknownDepts: [],
      error: `Upload blocked: The file contains ${fileDeptCount} unique department(s) (${sample}${fileDeptCount > 6 ? '…' : ''}), which exceeds your organisation's total department count (${budget.totalPermitted}).`,
    };
  }

  return {
    valid: true,
    budget,
    fileDeptCount,
    unknownDepts: [],
  };
}

export function evaluateManualDepartment({
  department = '',
  category = '',
  org = {},
} = {}) {
  const budget = getOrgDepartmentBudget(org);

  if (isIgnoredBlankExternalDepartment(department, category)) {
    return { valid: true, canonicalDepartment: 'General', budget };
  }

  const clean = String(department || '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return { valid: true, canonicalDepartment: '', budget };
  }

  if (budget.allowedList.length > 0) {
    const canonical = budget.allowedMap.get(clean.toLowerCase());
    if (canonical) {
      return { valid: true, canonicalDepartment: canonical, budget, isPrimary: true };
    }
    return {
      valid: false,
      canonicalDepartment: clean,
      budget,
      error: `Department "${clean}" is not in your organisation's configured department list (${budget.allowedList.join(', ')}). Please choose a configured department or add it in Organisation Profile.`,
    };
  }

  return {
    valid: true,
    canonicalDepartment: clean,
    budget,
  };
}
