import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Building2, Users, FileText, Plus, LogOut, CheckCircle2,
  AlertCircle, ShieldCheck, Copy, Check, Eye, EyeOff, Trash2, Edit3,
  Moon, Sun, Send, Mail, X, Search, LayoutDashboard, UserCheck,
  FolderKanban, User, ChevronLeft, ChevronRight, Upload,
  Download, Power, Activity, ArrowRight, Filter, Archive,
  CheckSquare, Square, RefreshCw, RotateCw, RotateCcw, Calendar,
  AlertTriangle, Clock, TrendingUp, BarChart3, MessageSquare, Sparkles, Lock
} from 'lucide-react';
import api from '../services/api';
import * as XLSX from 'xlsx';
import LocationFields from '../components/LocationFields';
import CampaignWizard from '../components/campaign/CampaignWizard';
import CampaignDetailsModal from '../components/campaign/CampaignDetailsModal';
import MarkdownEditor from '../components/common/MarkdownEditor';
import IstTimePicker from '../components/common/IstTimePicker';
import DeliveryModeToggle from '../components/common/DeliveryModeToggle';
import CampaignAnalysisSkeleton from '../components/campaign/CampaignAnalysisSkeleton';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import './DashboardPage.css';
import { getOrgMonogram } from '../utils/monogram';
import {
  getTodayIstDateStr,
  getNowIstTimeStr,
  formatIstDatePart,
  formatIstTimePart,
  formatIstDateDisplay,
  formatIstTimeDisplay,
  parseIstToMs,
  getIstMinuteFloorMs,
} from '../utils/istDateTime';
import {
  evaluateBulkDepartments,
  evaluateManualDepartment,
  isDepartmentAllowedForRow,
  normalizePrimaryDepartments,
  resolveCanonicalDepartment,
} from '../utils/departmentQuota';

const PRESET_CATEGORIES = [
  'Employee',
  'Department Head',
  'Faculty',
  'Student',
  'Customer',
  'Supplier',
  'External Partner',
  'Other',
];

const DIRECTORY_SCROLL_ROW_THRESHOLD = 8;

const SAMPLE_CSV_CONTENT = `Full Name,Email id,Alternate Email Address,Contact Number,Department,Designation,Employee / Stakeholder ID,Stakeholder Category
Manjula Jain,manjula@ibm.in,,9981239128,Marketing,BDE,IBM0178,Employee
Rahul Kulkarni,rahul.kulkarni@ibm.in,rahul.k.work@gmail.com,9845012303,Finance,Finance Analyst,IBM-EMP-1023,Employee
Divya Srinivasan,divya.srinivasan@ibm.in,,9845012304,Marketing,Marketing Lead,IBM-EMP-1024,Department Head
Sanjay Rao,sanjay.rao@ibm.in,,9845012305,Technology,Technical Architect,IBM-EMP-1025,Employee
Pooja Nair,pooja.nair@ibm.in,pooja.nair.personal@gmail.com,9845012306,Learning and Development,Corporate Trainer,IBM-EMP-1026,Faculty
Kiran Shah,kiran.shah@ibm.in,,9845012307,Operations,Operations Manager,IBM-EMP-1027,Department Head
Vikram Desai,vikram.desai@ibm.in,v.desai.alt@outlook.com,9845012309,Procurement,Vendor Relationship Manager,IBM-SUP-0012,Supplier
Mihir Joshi,mihir.joshi@ibm.in,,9845012310,Learning and Development,Graduate Trainee,IBM-STU-0005,Student`;

// Helper: Check if two domain base tokens are minor spelling variants or brand substrings
function isCloseDomainBrand(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if ((a.includes(b) || b.includes(a)) && Math.min(a.length, b.length) >= 4) return true;
  if (Math.abs(a.length - b.length) > 2) return false;
  if (Math.max(a.length, b.length) < 4) return false;
  const dp = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length] <= 2;
}

const EXTERNAL_STAKEHOLDER_CATEGORIES = new Set(['Customer', 'Supplier', 'External Partner', 'Other']);

// Validation helper: enforces registered organisation domain on internal categories and rejects misspelled company domains
export function validateOrgEmailDomain(email, orgDomain, orgName, category = '') {
  if (!email || !email.includes('@')) {
    return { valid: false, error: 'Enter a valid email address.' };
  }
  const cleanEmail = email.toLowerCase().trim();
  const emailDomain = cleanEmail.split('@')[1];
  if (!emailDomain || !emailDomain.includes('.')) {
    return { valid: false, error: 'Email must contain a valid domain (e.g. name@domain.com).' };
  }

  const cleanOrgDomain = (orgDomain || '').toLowerCase().trim().replace(/^@/, '');
  if (!cleanOrgDomain) {
    return { valid: true };
  }

  const isExactDomainMatch =
    emailDomain === cleanOrgDomain || emailDomain.endsWith('.' + cleanOrgDomain);

  if (isExactDomainMatch) {
    return { valid: true };
  }

  const cleanCategory = (category || '').trim();
  const isExternalCategory = !cleanCategory || EXTERNAL_STAKEHOLDER_CATEGORIES.has(cleanCategory);

  // Internal stakeholder categories (Employee, Department Head, Faculty, Student, or custom internal roles)
  // must strictly use the organisation's registered domain.
  if (!isExternalCategory) {
    return {
      valid: false,
      error: `Official work email for ${cleanCategory} must match your registered domain "@${cleanOrgDomain}" (got "@${emailDomain}").`,
    };
  }

  const orgDomainParts = cleanOrgDomain.split('.');
  const orgDomainBase = orgDomainParts[0];

  const orgNameTokens = (orgName || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 || (orgName && orgName.trim().length <= 3 && t.length >= 2));

  const brandKeys = Array.from(new Set([orgDomainBase, ...orgNameTokens].filter(Boolean)));
  const emailDomainParts = emailDomain.split('.');
  const emailDomainBase = emailDomainParts[0];
  let referencesCompany = isCloseDomainBrand(emailDomainBase, orgDomainBase);

  if (!referencesCompany) {
    for (const key of brandKeys) {
      if (
        emailDomainBase === key ||
        emailDomain.startsWith(key + '.') ||
        (key.length >= 4 && emailDomain.includes(key)) ||
        isCloseDomainBrand(emailDomainBase, key)
      ) {
        referencesCompany = true;
        break;
      }
    }
  }

  if (referencesCompany) {
    return {
      valid: false,
      error: `Company email must follow the exact registered domain "@${cleanOrgDomain}". "@${emailDomain}" is not permitted.`,
    };
  }

  return { valid: true };
}

// Smart CSV & Excel line parser handling quotes, tabs, semicolons, and resilient to arbitrary header names and missing headers
function parseCsvText(csvString, existingStakeholders = [], org = null) {
  if (!csvString || typeof csvString !== 'string') return [];
  const rawLines = csvString
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (rawLines.length === 0) return [];

  const splitLine = line => {
    const sep = (line.includes('\t') && !line.includes(',')) ? '\t' : (line.includes(';') && !line.includes(',') ? ';' : ',');
    const res = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === sep && !inQuotes) {
        res.push(cur.trim().replace(/^"|"$/g, ''));
        cur = '';
      } else {
        cur += ch;
      }
    }
    res.push(cur.trim().replace(/^"|"$/g, ''));
    return res;
  };

  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

  // Step 1: Detect header row (if any) in the first 8 lines
  let bestHeaderIdx = -1;
  let maxHeaderScore = 0;

  for (let i = 0; i < Math.min(rawLines.length, 8); i++) {
    const cols = splitLine(rawLines[i]).map(c => c.toLowerCase().replace(/[^a-z0-9]/g, ''));
    let score = 0;
    if (cols.some(c => c.includes('email') || c.includes('mail'))) score += 3;
    if (cols.some(c => c.includes('name') && !c.includes('org') && !c.includes('file'))) score += 2;
    if (cols.some(c => c.includes('dept') || c.includes('department'))) score += 1;
    if (cols.some(c => c.includes('role') || c.includes('desig') || c.includes('title'))) score += 1;
    if (cols.some(c => c.includes('phone') || c.includes('contact') || c.includes('mobile'))) score += 1;

    if (score >= 3 && score > maxHeaderScore) {
      maxHeaderScore = score;
      bestHeaderIdx = i;
    }
  }

  let headers = [];
  let dataLines = rawLines;

  if (bestHeaderIdx >= 0) {
    headers = splitLine(rawLines[bestHeaderIdx]).map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
    dataLines = rawLines.slice(bestHeaderIdx + 1);
  }

  const findHeaderIdx = matcher => {
    if (!headers.length) return -1;
    return headers.findIndex(h => matcher(h));
  };

  const headerEmailIdx = findHeaderIdx(h => (h.includes('email') || h.includes('mail')) && !h.includes('alt') && !h.includes('personal'));
  const headerAltEmailIdx = findHeaderIdx(h => h.includes('alt') || (h.includes('personal') && h.includes('mail')));
  const headerNameIdx = findHeaderIdx(h => h.includes('name') && !h.includes('org') && !h.includes('dept') && !h.includes('file'));
  const headerPhoneIdx = findHeaderIdx(h => h.includes('phone') || h.includes('contact') || h.includes('mobile') || h.includes('cell'));
  const headerDeptIdx = findHeaderIdx(h => h.includes('depart') || h.includes('dept'));
  const headerDesigIdx = findHeaderIdx(h => h.includes('desig') || h.includes('title') || h.includes('role') || h.includes('post'));
  const headerCatIdx = findHeaderIdx(h => h.includes('categor') || h.includes('group') || h.includes('type'));
  const headerEmpIdIdx = findHeaderIdx(h => h.includes('emp') || (h.includes('id') && !h.includes('email') && !h.includes('valid')));
  const headerStatusIdx = findHeaderIdx(h => h.includes('status'));
  const headerNotesIdx = findHeaderIdx(h => h.includes('note') || h.includes('remark') || h.includes('comment'));

  // Positional fallback for email if header not recognized
  let fallbackEmailIdx = -1;
  let fallbackNameIdx = -1;

  if (headerEmailIdx === -1) {
    const emailCounts = {};
    for (const line of dataLines.slice(0, 15)) {
      const cols = splitLine(line);
      cols.forEach((col, idx) => {
        if (emailRegex.test(col.trim())) {
          emailCounts[idx] = (emailCounts[idx] || 0) + 1;
        }
      });
    }
    let maxCount = 0;
    for (const [idx, count] of Object.entries(emailCounts)) {
      if (count > maxCount) {
        maxCount = count;
        fallbackEmailIdx = parseInt(idx, 10);
      }
    }
    if (fallbackEmailIdx > 0) {
      fallbackNameIdx = 0;
    }
  }

  const parsed = [];
  const existingEmailSet = new Set(
    (existingStakeholders || []).map(s => (s.email || '').toLowerCase().trim()).filter(Boolean)
  );
  const existingEmpIdSet = new Set(
    (existingStakeholders || []).map(s => (s.employee_id || '').toUpperCase().trim()).filter(Boolean)
  );
  const batchEmailSet = new Set();
  const batchEmpIdSet = new Set();

  for (const line of dataLines) {
    const cols = splitLine(line);
    if (!cols.length || cols.every(c => !c)) continue;

    // 1. Resolve email
    let email = '';
    if (headerEmailIdx >= 0 && cols[headerEmailIdx]) {
      const match = cols[headerEmailIdx].match(emailRegex);
      if (match) email = match[0];
    }
    if (!email && fallbackEmailIdx >= 0 && cols[fallbackEmailIdx]) {
      const match = cols[fallbackEmailIdx].match(emailRegex);
      if (match) email = match[0];
    }
    if (!email) {
      for (const col of cols) {
        const match = col.match(emailRegex);
        if (match) {
          email = match[0];
          break;
        }
      }
    }

    // Skip rows with no valid email (e.g. malformed rows, stray headers, titles)
    if (!email) continue;

    // 2. Resolve alternate email
    let alternateEmail = '';
    if (headerAltEmailIdx >= 0 && cols[headerAltEmailIdx]) {
      const match = cols[headerAltEmailIdx].match(emailRegex);
      if (match && match[0].toLowerCase() !== email.toLowerCase()) {
        alternateEmail = match[0];
      }
    }

    // 3. Resolve Full Name
    let fullName = '';
    if (headerNameIdx >= 0 && cols[headerNameIdx]) {
      fullName = cols[headerNameIdx];
    } else if (fallbackNameIdx >= 0 && cols[fallbackNameIdx]) {
      fullName = cols[fallbackNameIdx];
    } else {
      for (let c = 0; c < cols.length; c++) {
        const val = cols[c].trim();
        if (val && !val.includes('@') && !/^\+?[0-9\s-]{7,}$/.test(val) && val.length > 1) {
          fullName = val;
          break;
        }
      }
    }

    if (!fullName) {
      const userPart = email.split('@')[0];
      fullName = userPart.replace(/[._-]/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
    }

    // 4. Resolve contact
    let contact = '';
    if (headerPhoneIdx >= 0 && cols[headerPhoneIdx]) {
      contact = cols[headerPhoneIdx];
    } else {
      for (const val of cols) {
        const digits = val.replace(/\D/g, '');
        if (digits.length >= 10 && digits.length <= 13) {
          contact = val;
          break;
        }
      }
    }

    // 5. Department, Designation, Category, EmpID, Notes
    const rawDepartment = (headerDeptIdx >= 0 ? (cols[headerDeptIdx] || '').trim() : (cols[4] || '').trim()) || 'General';
    const department = org ? (resolveCanonicalDepartment(rawDepartment, org).canonical || rawDepartment) : rawDepartment;
    const designation = (headerDesigIdx >= 0 ? cols[headerDesigIdx] : '') || cols[5] || 'Member';
    const employeeId = (headerEmpIdIdx >= 0 ? cols[headerEmpIdIdx] : '') || (cols[6]?.includes('EMP') || cols[6]?.includes('STU') || cols[6]?.includes('SUP') ? cols[6] : (cols[7]?.includes('EMP') || cols[7]?.includes('STU') || cols[7]?.includes('SUP') ? cols[7] : ''));
    const category = (headerCatIdx >= 0 ? cols[headerCatIdx] : '') || (cols[7] && !cols[7].includes('EMP') ? cols[7] : (cols[6] && !cols[6].includes('EMP') ? cols[6] : 'Employee'));
    const status = (headerStatusIdx >= 0 ? cols[headerStatusIdx] : '') || 'Active';
    const notes = (headerNotesIdx >= 0 ? cols[headerNotesIdx] : '') || '';

    const cleanEmail = email.trim();
    const emailLower = cleanEmail.toLowerCase();
    const cleanEmpId = employeeId.trim();
    const empIdUpper = cleanEmpId.toUpperCase();

    let duplicateReason = '';
    let duplicateType = null;
    if (existingEmailSet.has(emailLower)) {
      duplicateReason = 'Matches existing email in directory';
      duplicateType = 'existing';
    } else if (batchEmailSet.has(emailLower)) {
      duplicateReason = 'Repeated email in uploaded file';
      duplicateType = 'batch';
    } else if (empIdUpper && existingEmpIdSet.has(empIdUpper)) {
      duplicateReason = `Matches existing Stakeholder ID "${cleanEmpId}" in directory`;
      duplicateType = 'existing';
    } else if (empIdUpper && batchEmpIdSet.has(empIdUpper)) {
      duplicateReason = `Repeated Stakeholder ID "${cleanEmpId}" in uploaded file`;
      duplicateType = 'batch';
    }

    batchEmailSet.add(emailLower);
    if (empIdUpper) batchEmpIdSet.add(empIdUpper);

    parsed.push({
      fullName: fullName.trim(),
      email: cleanEmail,
      alternateEmail: alternateEmail.trim(),
      contact: contact.trim(),
      department: department.trim(),
      designation: designation.trim(),
      category: category.trim(),
      employeeId: cleanEmpId,
      status: status.trim(),
      notes: notes.trim(),
      duplicateType,
      isExistingDuplicate: duplicateType === 'existing',
      isBatchDuplicate: duplicateType === 'batch',
      isDuplicate: Boolean(duplicateType),
      isValid: !duplicateType,
      duplicateReason,
    });
  }

  return parsed;
}

const SAMPLE_MANAGER_CSV_CONTENT = `Full Name,Phone Number,Official Email,Department,Designation
Hasan Shek,9912812398,shekhasan@ibm.com,Marketing,Digital Marketing Lead
Priya Nair,9000000001,priya.nair@ibm.com,Software,Software Development Manager`;

function parseManagerCsvText(csvString, existingManagers = [], org = null) {
  if (!csvString || typeof csvString !== 'string') return [];
  const rawLines = csvString
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (rawLines.length === 0) return [];

  const splitLine = line => {
    const sep = (line.includes('\t') && !line.includes(',')) ? '\t' : (line.includes(';') && !line.includes(',') ? ';' : ',');
    const res = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === sep && !inQuotes) {
        res.push(cur.trim().replace(/^"|"$/g, ''));
        cur = '';
      } else {
        cur += ch;
      }
    }
    res.push(cur.trim().replace(/^"|"$/g, ''));
    return res;
  };

  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;

  // Detect header row (if any) in the first 8 lines
  let bestHeaderIdx = -1;
  let maxHeaderScore = 0;

  for (let i = 0; i < Math.min(rawLines.length, 8); i++) {
    const cols = splitLine(rawLines[i]).map(c => c.toLowerCase().replace(/[^a-z0-9]/g, ''));
    let score = 0;
    if (cols.some(c => c.includes('email') || c.includes('mail'))) score += 3;
    if (cols.some(c => c.includes('name') && !c.includes('org') && !c.includes('file'))) score += 2;
    if (cols.some(c => c.includes('dept') || c.includes('department'))) score += 1;
    if (cols.some(c => c.includes('role') || c.includes('desig') || c.includes('title'))) score += 1;
    if (cols.some(c => c.includes('phone') || c.includes('contact') || c.includes('mobile'))) score += 1;

    if (score >= 3 && score > maxHeaderScore) {
      maxHeaderScore = score;
      bestHeaderIdx = i;
    }
  }

  let headers = [];
  let dataLines = rawLines;

  if (bestHeaderIdx >= 0) {
    headers = splitLine(rawLines[bestHeaderIdx]).map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
    dataLines = rawLines.slice(bestHeaderIdx + 1);
  }

  const findHeaderIdx = matcher => {
    if (!headers.length) return -1;
    return headers.findIndex(h => matcher(h));
  };

  const headerEmailIdx = findHeaderIdx(h => (h.includes('email') || h.includes('mail')) && !h.includes('alt'));
  const headerNameIdx = findHeaderIdx(h => h.includes('name') && !h.includes('org') && !h.includes('dept') && !h.includes('file'));
  const headerPhoneIdx = findHeaderIdx(h => h.includes('phone') || h.includes('contact') || h.includes('mobile') || h.includes('cell'));
  const headerDeptIdx = findHeaderIdx(h => h.includes('depart') || h.includes('dept'));
  const headerDesigIdx = findHeaderIdx(h => h.includes('desig') || h.includes('title') || h.includes('role') || h.includes('post'));

  // Positional fallback for email if header not recognized
  let fallbackEmailIdx = -1;
  let fallbackNameIdx = -1;

  if (headerEmailIdx === -1) {
    const emailCounts = {};
    for (const line of dataLines.slice(0, 15)) {
      const cols = splitLine(line);
      cols.forEach((col, idx) => {
        if (emailRegex.test(col.trim())) {
          emailCounts[idx] = (emailCounts[idx] || 0) + 1;
        }
      });
    }
    let maxCount = 0;
    for (const [idx, count] of Object.entries(emailCounts)) {
      if (count > maxCount) {
        maxCount = count;
        fallbackEmailIdx = parseInt(idx, 10);
      }
    }
    if (fallbackEmailIdx > 0) {
      fallbackNameIdx = 0;
    }
  }

  const parsed = [];
  const existingEmailSet = new Set(
    (existingManagers || []).map(m => (m.email || '').toLowerCase().trim()).filter(Boolean)
  );
  const batchEmailSet = new Set();

  for (const line of dataLines) {
    const cols = splitLine(line);
    if (!cols.length || cols.every(c => !c)) continue;

    // 1. Resolve email
    let email = '';
    if (headerEmailIdx >= 0 && cols[headerEmailIdx]) {
      const match = cols[headerEmailIdx].match(emailRegex);
      if (match) email = match[0];
    }
    if (!email && fallbackEmailIdx >= 0 && cols[fallbackEmailIdx]) {
      const match = cols[fallbackEmailIdx].match(emailRegex);
      if (match) email = match[0];
    }
    if (!email) {
      for (const col of cols) {
        const match = col.match(emailRegex);
        if (match) {
          email = match[0];
          break;
        }
      }
    }

    if (!email) continue;

    // 2. Resolve Full Name
    let fullName = '';
    if (headerNameIdx >= 0 && cols[headerNameIdx]) {
      fullName = cols[headerNameIdx];
    } else if (fallbackNameIdx >= 0 && cols[fallbackNameIdx]) {
      fullName = cols[fallbackNameIdx];
    } else {
      for (let c = 0; c < cols.length; c++) {
        const val = cols[c].trim();
        if (val && !val.includes('@') && !/^\+?[0-9\s-]{7,}$/.test(val) && val.length > 1) {
          fullName = val;
          break;
        }
      }
    }
    if (!fullName) {
      const userPart = email.split('@')[0];
      fullName = userPart.replace(/[._-]/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
    }

    // 3. Resolve phone
    let contactRaw = '';
    if (headerPhoneIdx >= 0 && cols[headerPhoneIdx]) {
      contactRaw = cols[headerPhoneIdx];
    } else {
      for (const val of cols) {
        const digits = val.replace(/\D/g, '');
        if (digits.length >= 10 && digits.length <= 13) {
          contactRaw = val;
          break;
        }
      }
    }
    const phone = contactRaw.replace(/\D/g, '');

    // 4. Resolve Department & Designation
    const rawDepartment = (headerDeptIdx >= 0 ? (cols[headerDeptIdx] || '').trim() : (cols[2] || '').trim()) || 'Operations';
    const department = org ? (resolveCanonicalDepartment(rawDepartment, org).canonical || rawDepartment) : rawDepartment;
    const designation = (headerDesigIdx >= 0 ? cols[headerDesigIdx] : '') || cols[3] || 'Campaign Manager';

    const emailLower = email.trim().toLowerCase();
    const isValidPhone = /^[0-9]{10}$/.test(phone);
    const isValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const formatOk = Boolean(fullName && isValidEmail && department && designation && isValidPhone);

    let duplicateType = null;
    let duplicateReason = '';
    if (formatOk) {
      if (existingEmailSet.has(emailLower)) {
        duplicateType = 'existing';
        duplicateReason = 'Matches existing manager/invite';
      } else if (batchEmailSet.has(emailLower)) {
        duplicateType = 'batch';
        duplicateReason = 'Repeated email in uploaded file';
      }
      batchEmailSet.add(emailLower);
    }

    const isValid = formatOk && !duplicateType;

    parsed.push({
      fullName: fullName.trim(),
      email: email.trim(),
      department: department.trim(),
      designation: designation.trim(),
      phone,
      contactRaw,
      formatOk,
      duplicateType,
      isExistingDuplicate: formatOk && duplicateType === 'existing',
      isBatchDuplicate: formatOk && duplicateType === 'batch',
      isValid,
      validationError: !fullName ? 'Missing name'
        : !isValidEmail ? 'Invalid email'
        : !department ? 'Missing department'
        : !designation ? 'Missing designation'
        : !isValidPhone ? 'Phone must be 10 digits'
        : duplicateReason
    });
  }

  return parsed;
}

export default function DashboardPage() {
  const { user, logout, login, isAdmin, isManager, updateUser } = useAuth();
  const { theme, toggleTheme } = useTheme();

  // Sidebar collapse & URL-synced active view (keeps browser Back/Forward inside dashboard without logging out)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  // Strict role separation: Administrators and Campaign Managers operate in dedicated portals
  const portalMode = isAdmin ? 'ADMIN' : 'MANAGER';
  const [searchParams, setSearchParams] = useSearchParams();
  const VALID_VIEWS = [
    'dashboard',
    'managers',
    'stakeholders',
    'all_campaigns',
    'my_campaigns',
    'create_campaign',
    'analysis',
    'profile',
    'personal_profile',
  ];
  const rawView = searchParams.get('view') || 'dashboard';
  const activeView = VALID_VIEWS.includes(rawView) ? rawView : 'dashboard';
  const setActiveView = useCallback(
    nextView => {
      if (!nextView || nextView === 'dashboard') {
        setSearchParams({});
      } else {
        setSearchParams({ view: nextView });
      }
    },
    [setSearchParams]
  );

  // ── Core Data States ──
  const [stats, setStats] = useState({
    totalCampaignManagers: 0,
    totalStakeholders: 0,
    activeStakeholders: 0,
    totalCampaigns: 0,
    activeCampaigns: 0,
    completedCampaigns: 0,
    draftCampaigns: 0,
    totalFeedbackSubmissions: 0,
    myTotalCampaigns: 0,
    myActiveCampaigns: 0,
    myCompletedCampaigns: 0,
    myDraftCampaigns: 0,
    myFeedbackSubmissions: 0,
  });
  const [activities, setActivities] = useState([]);
  const [managerSentiment, setManagerSentiment] = useState({ positive: 0, neutral: 0, negative: 0 });
  const [managerRecentFeedback, setManagerRecentFeedback] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [selectedAnalysisCampaignId, setSelectedAnalysisCampaignId] = useState(null);
  const [analysisTrigger, setAnalysisTrigger] = useState(null);
  const [deletedCampaigns, setDeletedCampaigns] = useState([]);
  const [loadingCampaigns, setLoadingCampaigns] = useState(true);

  // In-Progress Consultation Draft State (auto-saved in localStorage)
  const [localDraftInfo, setLocalDraftInfo] = useState(null);
  const wizardApiRef = useRef(null);
  const [deletingShId, setDeletingShId] = useState(null);

  const checkLocalDraft = () => {
    try {
      const raw = localStorage.getItem('potentpolicy_wizard_draft_new');
      if (raw) {
        const parsed = JSON.parse(raw);
        const sameOrg = !user?.organisationId || !parsed.ownerOrgId || parsed.ownerOrgId === user.organisationId;
        const sameUser = !user?.id || !parsed.ownerUserId || parsed.ownerUserId === user.id;
        const hasContent = sameOrg && sameUser && Boolean(
          (parsed.title && parsed.title.trim()) ||
          (parsed.description && parsed.description.trim()) ||
          (parsed.objectives && parsed.objectives.trim()) ||
          (parsed.additionalInstructions && parsed.additionalInstructions.trim()) ||
          parsed.openingDate ||
          parsed.closingDate ||
          (Array.isArray(parsed.selectedStakeholderIds) && parsed.selectedStakeholderIds.length > 0) ||
          (Array.isArray(parsed.questions) && parsed.questions.some(q => q.questionText && q.questionText.trim()))
        );
        if (hasContent) {
          setLocalDraftInfo({
            title: parsed.title?.trim() || 'Untitled Consultation Campaign',
            savedAt: parsed.savedAt || 'recently',
            questionCount: Array.isArray(parsed.questions) ? parsed.questions.length : 1,
            stakeholderCount: Array.isArray(parsed.selectedStakeholderIds) ? parsed.selectedStakeholderIds.length : 0,
            rawPayload: parsed,
          });
          return;
        }
      }
    } catch (e) {}
    setLocalDraftInfo(null);
  };

  const [managers, setManagers] = useState([]);
  const [stakeholders, setStakeholders] = useState([]);
  const [loadingMembers, setLoadingMembers] = useState(false);

  // ── Filters & Search States ──
  // Campaign Managers View Filters
  const [managerSearch, setManagerSearch] = useState('');
  const [managerDeptFilter, setManagerDeptFilter] = useState('ALL');
  const [managerStatusFilter, setManagerStatusFilter] = useState('ALL');
  const [managerDateFilter, setManagerDateFilter] = useState('ALL');
  const [filterByManagerId, setFilterByManagerId] = useState(null);

  // Central Stakeholder Directory Filters
  const [shSearch, setShSearch] = useState('');
  const [shDeptFilter, setShDeptFilter] = useState('ALL');
  const [shDesigFilter, setShDesigFilter] = useState('ALL');
  const [shCatFilter, setShCatFilter] = useState('ALL');
  const [shStatusFilter, setShStatusFilter] = useState('ALL');
  const [selectedShIds, setSelectedShIds] = useState([]);
  const [selectedManagerKeys, setSelectedManagerKeys] = useState([]);
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(null); // { entity: 'stakeholders'|'managers', mode: 'selected'|'all', count: number }
  const [bulkDeleting, setBulkDeleting] = useState(false);

  // Campaigns View Filters
  const [campaignSubTab, setCampaignSubTab] = useState('active'); // 'active' | 'deleted'
  const [campaignSearch, setCampaignSearch] = useState('');
  const [campaignStatusFilter, setCampaignStatusFilter] = useState('ALL');
  const [campaignDateFrom, setCampaignDateFrom] = useState('');
  const [campaignDateTo, setCampaignDateTo] = useState('');

  // ── Create Campaign Page / Modal State ──
  const [campaignForm, setCampaignForm] = useState({
    title: '',
    description: '',
    objectives: '',
    openingDate: '',
    closingDate: '',
    questions: [''],
  });
  const [createSelectedShIds, setCreateSelectedShIds] = useState([]);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerDept, setPickerDept] = useState('ALL');
  const [pickerDesig, setPickerDesig] = useState('ALL');
  const [pickerCat, setPickerCat] = useState('ALL');

  // ── Modals State ──
  const [showInviteManagerModal, setShowInviteManagerModal] = useState(false);
  const [inviteManagerForm, setInviteManagerForm] = useState({
    fullName: '',
    email: '',
    department: '',
    designation: '',
    phone: '',
  });
  const [inviteManagerErrors, setInviteManagerErrors] = useState({});
  const [invitingManager, setInvitingManager] = useState(false);
  const [resendingInviteEmail, setResendingInviteEmail] = useState(null);

  // Bulk Manager CSV Import Modal State
  const [showBulkManagerCsvModal, setShowBulkManagerCsvModal] = useState(false);
  const [managerCsvRawText, setManagerCsvRawText] = useState('');
  const [managerCsvPreviewRows, setManagerCsvPreviewRows] = useState([]);
  const [managerUploadedFileName, setManagerUploadedFileName] = useState('');
  const [importingManagerCsv, setImportingManagerCsv] = useState(false);
  const managerFileInputRef = useRef(null);
  const stakeholderFileInputRef = useRef(null);

  const [showEditManagerModal, setShowEditManagerModal] = useState(false);
  const [editingManager, setEditingManager] = useState(null);
  const [editManagerForm, setEditManagerForm] = useState({
    fullName: '',
    email: '',
    department: '',
    designation: '',
    phone: '',
  });

  const [showStakeholderModal, setShowStakeholderModal] = useState(false);
  const [editingStakeholder, setEditingStakeholder] = useState(null);
  const [stakeholderForm, setStakeholderForm] = useState({
    fullName: '',
    email: '',
    alternateEmail: '',
    contact: '',
    department: '',
    designation: '',
    category: 'Employee',
    customCategory: '',
    employeeId: '',
    status: 'Active',
    notes: '',
  });
  const [stakeholderFormErrors, setStakeholderFormErrors] = useState({});
  const [savingStakeholder, setSavingStakeholder] = useState(false);
  const [updatingDeliveryId, setUpdatingDeliveryId] = useState(null);
  const [bulkUpdatingDelivery, setBulkUpdatingDelivery] = useState(false);
  const [sendingInviteId, setSendingInviteId] = useState(null);
  const [sendingBulkInvites, setSendingBulkInvites] = useState(false);

  // Bulk CSV Import Modal
  const [showBulkCsvModal, setShowBulkCsvModal] = useState(false);
  const [csvRawText, setCsvRawText] = useState('');
  const [csvPreviewRows, setCsvPreviewRows] = useState([]);
  const [uploadedFileName, setUploadedFileName] = useState('');
  const [importingCsv, setImportingCsv] = useState(false);
  const [bulkDupPrompt, setBulkDupPrompt] = useState(null);

  // Edit Campaign Modal
  const [showEditCampaignModal, setShowEditCampaignModal] = useState(false);
  const [editingCampaign, setEditingCampaign] = useState(null);
  const [savingCampaign, setSavingCampaign] = useState(false);

  // Campaign Details & Stakeholder Participation Modal
  const [showCampaignDetailsModal, setShowCampaignDetailsModal] = useState(false);
  const [campaignDetails, setCampaignDetails] = useState(null);
  const [loadingCampaignDetails, setLoadingCampaignDetails] = useState(false);

  // Manage Draft Participants Modal
  const [showParticipantsModal, setShowParticipantsModal] = useState(false);
  const [managingCampaign, setManagingCampaign] = useState(null);
  const [selectedStakeholderIds, setSelectedStakeholderIds] = useState([]);

  // Delete Campaign Confirmation Modal (with Reason)
  const [showDeleteCampaignModal, setShowDeleteCampaignModal] = useState(false);
  const [deletingCampaign, setDeletingCampaign] = useState(null);
  const [deletionReason, setDeletionReason] = useState('');
  const [sendingDeletionRequest, setSendingDeletionRequest] = useState(false);

  // Revert / Restart Campaign to Draft state
  const [revertingCampaign, setRevertingCampaign] = useState(null);
  const [showRevertModal, setShowRevertModal] = useState(false);
  const [revertingMode, setRevertingMode] = useState(null); // null | 'clear' | 'keep'
  const [revertingCampaignId, setRevertingCampaignId] = useState(null);

  // Multi-manager visibility & Unified Campaign Access / Ownership Control
  const [campaignScopeFilter, setCampaignScopeFilter] = useState('MINE'); // 'MINE' | 'OTHERS' | 'ALL'
  const [showPermModal, setShowPermModal] = useState(false);
  const [permCampaign, setPermCampaign] = useState(null);
  const [accessOwnerId, setAccessOwnerId] = useState('');
  const [accessReason, setAccessReason] = useState('');
  const [permManagerIds, setPermManagerIds] = useState([]);
  const [savingPerms, setSavingPerms] = useState(false);

  // Permanent Delete Campaign Modal (Administrator Only)
  const [showPermanentDeleteModal, setShowPermanentDeleteModal] = useState(false);
  const [permanentDeleteCampaign, setPermanentDeleteCampaign] = useState(null);
  const [permanentDeleteLoading, setPermanentDeleteLoading] = useState(false);

  // Responses Modal
  const [showResponsesModal, setShowResponsesModal] = useState(false);
  const [responsesData, setResponsesData] = useState(null);
  const [loadingResponses, setLoadingResponses] = useState(false);
  const [responsesPage, setResponsesPage] = useState(1);
  const [responsesPageSize, setResponsesPageSize] = useState(15);
  const [responsesViewMode, setResponsesViewMode] = useState('by_question'); // 'by_question' | 'by_stakeholder' | 'table'
  const [responsesFilterQ, setResponsesFilterQ] = useState('all');
  const [responsesSearchText, setResponsesSearchText] = useState('');
  const [deletingResponse, setDeletingResponse] = useState(null);
  const [deletingResponseLoading, setDeletingResponseLoading] = useState(false);
  const [showDeleteAllResponsesModal, setShowDeleteAllResponsesModal] = useState(false);
  const [deleteAllResponsesLoading, setDeleteAllResponsesLoading] = useState(false);

  // Unsaved Wizard & Profile Navigation Guard
  const [pendingNav, setPendingNav] = useState(null);
  const [showNavWarningModal, setShowNavWarningModal] = useState(false);
  const [profileNavWarning, setProfileNavWarning] = useState(null);

  // Profile Form State
  const [profileForm, setProfileForm] = useState({
    firstName: user?.firstName || '',
    lastName: user?.lastName || '',
    email: user?.email || '',
    department: user?.department || '',
    designation: user?.designation || '',
    phone: user?.phone || '',
  });
  const [savingProfile, setSavingProfile] = useState(false);

  // Admin Email Change OTP Verification Modal State
  const [showEmailOtpModal, setShowEmailOtpModal] = useState(false);
  const [pendingNewEmail, setPendingNewEmail] = useState('');
  const [emailOtpCode, setEmailOtpCode] = useState('');
  const [emailOtpError, setEmailOtpError] = useState('');
  const [verifyingEmailOtp, setVerifyingEmailOtp] = useState(false);
  const [emailOtpCooldown, setEmailOtpCooldown] = useState(0);

  // Change Password Modal State (Admin & Campaign Manager)
  const [showChangePwdModal, setShowChangePwdModal] = useState(false);
  const [changePwdForm, setChangePwdForm] = useState({ newPassword: '', confirmPassword: '' });
  const [showChangeNewPwd, setShowChangeNewPwd] = useState(false);
  const [showChangeConfirmPwd, setShowChangeConfirmPwd] = useState(false);
  const [changePwdError, setChangePwdError] = useState('');
  const [changePwdSuccess, setChangePwdSuccess] = useState('');
  const [changingPwd, setChangingPwd] = useState(false);

  // Delete Account Modal State (Admin 3-option flow & Manager 1-click flow)
  const [showDeleteAccountModal, setShowDeleteAccountModal] = useState(false);
  const [deleteAccountMode, setDeleteAccountMode] = useState(null); // null | 'transfer_manager' | 'new_admin' | 'delete_org'
  const [transferManagerId, setTransferManagerId] = useState('');
  const [newAdminForm, setNewAdminForm] = useState({
    firstName: '',
    lastName: '',
    email: '',
    phone: '',
    department: '',
    designation: '',
  });
  const [pendingAdminTransfer, setPendingAdminTransfer] = useState(null);
  const [deleteAccountLoading, setDeleteAccountLoading] = useState(false);
  const [deleteAccountError, setDeleteAccountError] = useState('');
  const [transferSuccessState, setTransferSuccessState] = useState(null);
  const [logoutCountdown, setLogoutCountdown] = useState(null);
  const suppressFocusRefreshRef = useRef(false);

  // Organisation Profile State (Admin view & edit)
  const [orgProfile, setOrgProfile] = useState(null);
  const configuredDepartments = useMemo(() => {
    const raw =
      orgProfile?.primaryDepartments && orgProfile.primaryDepartments.length > 0
        ? orgProfile.primaryDepartments
        : user?.primaryDepartments || [];
    return normalizePrimaryDepartments(raw);
  }, [orgProfile?.primaryDepartments, user?.primaryDepartments]);
  const [orgForm, setOrgForm] = useState({
    name: user?.orgName || '',
    displayName: user?.displayName || '',
    orgType: user?.orgType || 'Private Company',
    industry: user?.industry || 'Information Technology',
    website: user?.website || '',
    logoUrl: user?.logoUrl || '',
    description: user?.description || '',
    yearEstablished: user?.yearEstablished || '',
    domain: user?.domain || '',
    country: user?.country || '',
    state: user?.state || '',
    city: user?.city || '',
    registeredAddress: '',
    postalCode: '',
    contactEmail: user?.email || '',
    contactNumber: user?.phone || '',
    size: user?.size || 'Medium (51–250 employees)',
    employeeCount: user?.employeeCount || '',
    departmentCount: user?.departmentCount || '',
    primaryDepartmentCount:
      Array.isArray(user?.primaryDepartments) && user.primaryDepartments.length > 0
        ? user.primaryDepartments.length
        : (user?.primaryDepartmentCount || 0),
    branchCount: user?.branchCount || '',
    primaryDepartments: Array.isArray(user?.primaryDepartments) ? user.primaryDepartments : [],
    organisationStructure: user?.organisationStructure || 'Centralised',
  });
  const [customOrgDept, setCustomOrgDept] = useState('');
  const [savingOrgProfile, setSavingOrgProfile] = useState(false);
  const [isEditingOrg, setIsEditingOrg] = useState(false);
  const [isEditingPersonal, setIsEditingPersonal] = useState(false);
  const isEditingOrgRef = useRef(false);
  const isEditingPersonalRef = useRef(false);

  const buildProfileFormFromUser = u => ({
    firstName: u?.firstName || '',
    lastName: u?.lastName || '',
    email: u?.email || '',
    department: resolveCanonicalDepartment(u?.department || '', orgProfile || u || {}).canonical || '',
    designation: u?.designation || '',
    phone: u?.phone || '',
  });

  const buildOrgFormFromProfile = o => ({
    name: o?.name || '',
    displayName: o?.displayName || '',
    orgType: o?.orgType || 'Private Company',
    industry: o?.industry || 'Information Technology',
    website: o?.website || '',
    logoUrl: o?.logoUrl || '',
    description: o?.description || '',
    yearEstablished: o?.yearEstablished || '',
    domain: o?.domain || '',
    country: o?.country || '',
    state: o?.state || '',
    city: o?.city || '',
    registeredAddress: o?.registeredAddress || '',
    postalCode: o?.postalCode || '',
    contactEmail: o?.contactEmail || '',
    contactNumber: o?.contactNumber || '',
    size: o?.size || 'Medium (51–250 employees)',
    employeeCount: o?.employeeCount ?? '',
    departmentCount: o?.departmentCount ?? '',
    primaryDepartmentCount:
      Array.isArray(o?.primaryDepartments) && o.primaryDepartments.length > 0
        ? o.primaryDepartments.length
        : (o?.primaryDepartmentCount || 0),
    branchCount: o?.branchCount ?? '',
    primaryDepartments: Array.isArray(o?.primaryDepartments) ? o.primaryDepartments : [],
    organisationStructure: o?.organisationStructure || 'Centralised',
  });

  const hasUnsavedPersonalChanges = () => {
    if (!user) return false;
    const saved = buildProfileFormFromUser(user);
    return ['firstName', 'lastName', 'email', 'department', 'designation', 'phone'].some(
      k => String(profileForm[k] ?? '').trim() !== String(saved[k] ?? '').trim()
    );
  };

  const hasUnsavedOrgChanges = () => {
    if (!orgProfile) return false;
    if (customOrgDept.trim()) return true;
    const saved = buildOrgFormFromProfile(orgProfile);
    const scalarFields = [
      'name',
      'displayName',
      'orgType',
      'industry',
      'website',
      'logoUrl',
      'description',
      'yearEstablished',
      'domain',
      'country',
      'state',
      'city',
      'registeredAddress',
      'postalCode',
      'contactEmail',
      'contactNumber',
      'size',
      'employeeCount',
      'departmentCount',
      'branchCount',
      'organisationStructure',
    ];
    if (scalarFields.some(k => String(orgForm[k] ?? '').trim() !== String(saved[k] ?? '').trim())) {
      return true;
    }
    const currDepts = (orgForm.primaryDepartments || []).map(d => String(d || '').trim());
    const savedDepts = (saved.primaryDepartments || []).map(d => String(d || '').trim());
    if (currDepts.length !== savedDepts.length) return true;
    return currDepts.some((d, i) => d !== savedDepts[i]);
  };

  const resetPersonalEditState = () => {
    if (user) {
      setProfileForm(buildProfileFormFromUser(user));
    }
    isEditingPersonalRef.current = false;
    setIsEditingPersonal(false);
  };

  const resetOrgEditState = () => {
    if (orgProfile) {
      setOrgForm(buildOrgFormFromProfile(orgProfile));
    }
    setCustomOrgDept('');
    isEditingOrgRef.current = false;
    setIsEditingOrg(false);
  };

  // Toast & Clipboard
  const [uiMessage, setUiMessage] = useState({ text: '', type: 'success' });
  const [copiedCode, setCopiedCode] = useState(false);

  const showToast = (text, type = 'success') => {
    setUiMessage({ text, type });
    setTimeout(() => setUiMessage({ text: '', type: 'success' }), 4200);
  };

  useEffect(() => {
    isEditingOrgRef.current = isEditingOrg;
  }, [isEditingOrg]);

  useEffect(() => {
    isEditingPersonalRef.current = isEditingPersonal;
  }, [isEditingPersonal]);

  // Sync profile form when user updates (skip overwriting while actively editing)
  useEffect(() => {
    if (user && !isEditingPersonalRef.current) {
      setProfileForm(buildProfileFormFromUser(user));
    }
  }, [user]);

  useEffect(() => {
    if (emailOtpCooldown <= 0) return;
    const t = setTimeout(() => setEmailOtpCooldown(c => c - 1), 1000);
    return () => clearTimeout(t);
  }, [emailOtpCooldown]);

  // ── Data Fetching ──
  const fetchStatsAndActivity = async () => {
    try {
      const [statsRes, actRes] = await Promise.all([
        api.get('/members/stats'),
        isAdmin ? api.get('/members/activity') : Promise.resolve({ activities: [] }),
      ]);
      if (statsRes?.stats) setStats(statsRes.stats);
      if (statsRes?.mySentiment) setManagerSentiment(statsRes.mySentiment);
      if (statsRes?.recentFeedback) setManagerRecentFeedback(statsRes.recentFeedback);
      if (actRes?.activities) setActivities(actRes.activities);
    } catch (err) {
      console.warn('Failed to fetch dashboard stats:', err.message);
    }
  };

  const fetchCampaigns = async (silent = false) => {
    if (!silent) setLoadingCampaigns(true);
    try {
      const res = await api.get('/campaigns');
      setCampaigns(res.campaigns || []);
      setDeletedCampaigns(res.deletedCampaigns || []);
      setLoadingCampaigns(false);
    } catch (err) {
      setLoadingCampaigns(false);
      if (!silent) showToast(err.message, 'error');
    }
  };

  const fetchMembers = async (silent = false) => {
    if (!silent) setLoadingMembers(true);
    try {
      const res = await api.get('/members');
      setManagers(res.managers || []);
      setStakeholders(res.stakeholders || []);
      setLoadingMembers(false);
    } catch (err) {
      setLoadingMembers(false);
      if (!silent) showToast(err.message, 'error');
    }
  };

  const fetchOrgProfile = async () => {
    try {
      const res = await api.get('/organisation/profile');
      if (res?.organisation) {
        const o = res.organisation;
        setOrgProfile(o);
        // Never overwrite unsaved edits while the Administrator is actively editing the form
        if (!isEditingOrgRef.current) {
          setOrgForm(buildOrgFormFromProfile(o));
        }
      }
    } catch (err) {
      console.warn('Failed to fetch organisation profile:', err.message);
    }
  };

  const refreshAllData = (silent = false) => {
    fetchStatsAndActivity();
    fetchCampaigns(silent);
    fetchMembers(silent);
    fetchOrgProfile();
    checkLocalDraft();
  };

  useEffect(() => {
    refreshAllData(false);
  }, [activeView, portalMode]);

  // Silently sync when returning to the Admin Portal tab (without flashing "Loading...")
  useEffect(() => {
    const handleFocus = () => {
      if (!suppressFocusRefreshRef.current) {
        refreshAllData(true);
      }
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
    };
  }, [activeView, portalMode]);

  // Load any pending Admin ownership transfer on mount (or if transfer completed offline, trigger countdown + finalize)
  useEffect(() => {
    if (!isAdmin) return;
    if (user?.transferCompleted && !transferSuccessState) {
      suppressFocusRefreshRef.current = true;
      setTransferSuccessState({
        message: user.transferCompleted.message || 'Admin changed successfully.',
        needsFinalize: true,
      });
      setShowDeleteAccountModal(true);
      setLogoutCountdown(5);
      return;
    }
    let active = true;
    api.get('/auth/admin/pending-transfer')
      .then(res => {
        if (active && res?.pendingTransfer) {
          setPendingAdminTransfer(res.pendingTransfer);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isAdmin, user?.transferCompleted]);

  useEffect(() => {
    if (logoutCountdown === null) return;
    if (logoutCountdown <= 0) {
      (async () => {
        if (transferSuccessState?.needsFinalize) {
          try {
            await api.post('/auth/admin/finalize-transfer-logout', {});
          } catch {
            // Best-effort finalize; server cleanup handles fallback
          }
        }
        logout();
      })();
      return;
    }
    const timer = setTimeout(() => {
      setLogoutCountdown(c => (c !== null && c > 0 ? c - 1 : 0));
    }, 1000);
    return () => clearTimeout(timer);
  }, [logoutCountdown, logout, transferSuccessState]);

  // Continuously poll transfer status anywhere in DashboardPage while an Admin transfer is pending
  useEffect(() => {
    if (!isAdmin || !pendingAdminTransfer?.token || transferSuccessState) return;
    let active = true;
    const interval = setInterval(async () => {
      try {
        const res = await api.get(`/auth/admin/transfer-status/${encodeURIComponent(pendingAdminTransfer.token)}`);
        if (!active) return;
        if (res.verified) {
          suppressFocusRefreshRef.current = true;
          if (res.activityLog) {
            setActivities(prev => [res.activityLog, ...prev]);
          }
          setPendingAdminTransfer(null);
          setTransferSuccessState({
            message: 'Admin changed successfully.',
            needsFinalize: true,
          });
          setShowDeleteAccountModal(true);
          setLogoutCountdown(5);
          showToast('Admin changed successfully.');
        } else if (res.expired) {
          setPendingAdminTransfer(null);
          setDeleteAccountMode(null);
          setDeleteAccountError('Verification link expired. Your account remains active.');
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 2000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [isAdmin, pendingAdminTransfer, transferSuccessState]);

  // ── Derived Distinct Lists for Filters ──
  const shDepartments = useMemo(
    () => [...new Set(stakeholders.map(s => s.department).filter(Boolean))].sort(),
    [stakeholders]
  );
  const shDesignations = useMemo(
    () => [...new Set(stakeholders.map(s => s.designation).filter(Boolean))].sort(),
    [stakeholders]
  );
  const shCategories = useMemo(
    () => [...new Set(stakeholders.map(s => s.category).filter(Boolean))].sort(),
    [stakeholders]
  );
  const managerDepartments = useMemo(
    () => [...new Set(managers.map(m => m.department).filter(Boolean))].sort(),
    [managers]
  );

  // Filtered Campaign Managers
  const filteredManagers = useMemo(() => {
    return managers.filter(m => {
      const q = managerSearch.toLowerCase().trim();
      const fullName = `${m.first_name || ''} ${m.last_name || ''}`.toLowerCase();
      const matchSearch =
        !q ||
        fullName.includes(q) ||
        (m.email || '').toLowerCase().includes(q) ||
        (m.phone || '').toLowerCase().includes(q) ||
        (m.department || '').toLowerCase().includes(q);
      const matchDept = managerDeptFilter === 'ALL' || m.department === managerDeptFilter;
      const matchStatus = managerStatusFilter === 'ALL' || m.status === managerStatusFilter;

      let matchDate = true;
      if (managerDateFilter !== 'ALL') {
        const rawDate = m.created_at || m.createdAt;
        if (!rawDate) {
          matchDate = false;
        } else {
          const itemDate = new Date(rawDate);
          const now = new Date();
          const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

          if (managerDateFilter === 'today') {
            matchDate = itemDate >= startOfToday;
          } else if (managerDateFilter === 'last_7') {
            const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
            matchDate = itemDate >= sevenDaysAgo;
          } else if (managerDateFilter === 'last_30') {
            const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
            matchDate = itemDate >= thirtyDaysAgo;
          } else if (managerDateFilter === 'this_month') {
            const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
            matchDate = itemDate >= startOfMonth;
          } else if (managerDateFilter === 'this_year') {
            const startOfYear = new Date(now.getFullYear(), 0, 1);
            matchDate = itemDate >= startOfYear;
          }
        }
      }

      return matchSearch && matchDept && matchStatus && matchDate;
    });
  }, [managers, managerSearch, managerDeptFilter, managerStatusFilter, managerDateFilter]);

  // Filtered Stakeholders (Admin Directory)
  const filteredStakeholders = useMemo(() => {
    return stakeholders.filter(s => {
      const q = shSearch.toLowerCase().trim();
      const fullName = `${s.first_name || ''} ${s.last_name || ''}`.toLowerCase();
      const matchSearch =
        !q ||
        fullName.includes(q) ||
        (s.email || '').toLowerCase().includes(q) ||
        (s.alternate_email || '').toLowerCase().includes(q) ||
        (s.employee_id || '').toLowerCase().includes(q);
      const matchDept = shDeptFilter === 'ALL' || s.department === shDeptFilter;
      const matchDesig = shDesigFilter === 'ALL' || s.designation === shDesigFilter;
      const matchCat = shCatFilter === 'ALL' || s.category === shCatFilter;
      const matchStatus = shStatusFilter === 'ALL' || s.status === shStatusFilter;
      return matchSearch && matchDept && matchDesig && matchCat && matchStatus;
    });
  }, [stakeholders, shSearch, shDeptFilter, shDesigFilter, shCatFilter, shStatusFilter]);

  // Filtered-aware selections: only items currently visible under active filters can be bulk-selected/deleted
  const getManagerRowKey = m => (m.id ? `user:${m.id}` : `invite:${m.invitation_id || m.email}`);

  const effectiveSelectedShIds = useMemo(() => {
    const visibleIdSet = new Set(filteredStakeholders.map(s => s.id));
    return selectedShIds.filter(id => visibleIdSet.has(id));
  }, [selectedShIds, filteredStakeholders]);

  const allStakeholderDeliveryState = useMemo(() => {
    if (filteredStakeholders.length === 0) return null;
    let hasPotent = false;
    let hasBoth = false;
    for (const s of filteredStakeholders) {
      const mode = String(s.email_delivery_mode || 'POTENTMAIL').toUpperCase() === 'BOTH' ? 'BOTH' : 'POTENTMAIL';
      if (mode === 'BOTH') hasBoth = true;
      else hasPotent = true;
      if (hasPotent && hasBoth) return 'MIXED';
    }
    return hasBoth ? 'BOTH' : 'POTENTMAIL';
  }, [filteredStakeholders]);

  const effectiveSelectedManagerKeys = useMemo(() => {
    const visibleKeySet = new Set(
      filteredManagers.filter(m => m.id !== user?.id).map(getManagerRowKey)
    );
    return selectedManagerKeys.filter(k => visibleKeySet.has(k));
  }, [selectedManagerKeys, filteredManagers, user?.id]);

  // Active Stakeholders for Campaign Manager Picker
  const activeStakeholders = useMemo(
    () => stakeholders.filter(s => s.status === 'active' || s.is_active === true),
    [stakeholders]
  );

  const filteredPickerStakeholders = useMemo(() => {
    return activeStakeholders.filter(s => {
      const q = pickerSearch.toLowerCase().trim();
      const fullName = `${s.first_name || ''} ${s.last_name || ''}`.toLowerCase();
      const matchSearch =
        !q ||
        fullName.includes(q) ||
        (s.email || '').toLowerCase().includes(q) ||
        (s.department || '').toLowerCase().includes(q);
      const matchDept = pickerDept === 'ALL' || s.department === pickerDept;
      const matchDesig = pickerDesig === 'ALL' || s.designation === pickerDesig;
      const matchCat = pickerCat === 'ALL' || s.category === pickerCat;
      return matchSearch && matchDept && matchDesig && matchCat;
    });
  }, [activeStakeholders, pickerSearch, pickerDept, pickerDesig, pickerCat]);

  const activeOrgManagers = useMemo(
    () => managers.filter(m => m.type === 'active' && m.account_status === 'ACTIVE'),
    [managers]
  );

  const hasPeerManagers = useMemo(
    () => activeOrgManagers.length > 1 || campaigns.some(c => c.created_by !== user?.id),
    [activeOrgManagers, campaigns, user?.id]
  );

  const showCampaignManagerCol = portalMode === 'ADMIN' || campaignScopeFilter !== 'MINE';

  // Filtered Campaigns
  const displayedCampaigns = useMemo(() => {
    const source = campaignSubTab === 'deleted' ? deletedCampaigns : campaigns;
    return source.filter(c => {
      if (portalMode === 'MANAGER' && campaignSubTab === 'active') {
        if (campaignScopeFilter === 'MINE' && c.created_by !== user?.id) return false;
        if (campaignScopeFilter === 'OTHERS' && c.created_by === user?.id) return false;
      }
      if (filterByManagerId && c.created_by !== filterByManagerId) {
        return false;
      }
      const q = campaignSearch.toLowerCase().trim();
      const matchSearch =
        !q ||
        (c.title || '').toLowerCase().includes(q) ||
        (c.campaign_code || '').toLowerCase().includes(q) ||
        `${c.creator_first_name || ''} ${c.creator_last_name || ''}`.toLowerCase().includes(q);
      const matchStatus = campaignStatusFilter === 'ALL' || c.status === campaignStatusFilter;

      let matchDate = true;
      if (campaignDateFrom) {
        const cDate = c.opening_date ? c.opening_date.slice(0, 10) : '';
        if (cDate < campaignDateFrom) matchDate = false;
      }
      if (campaignDateTo) {
        const cDate = c.opening_date ? c.opening_date.slice(0, 10) : '';
        if (cDate > campaignDateTo) matchDate = false;
      }

      return matchSearch && matchStatus && matchDate;
    });
  }, [campaigns, deletedCampaigns, campaignSubTab, campaignScopeFilter, campaignSearch, campaignStatusFilter, campaignDateFrom, campaignDateTo, filterByManagerId, portalMode, user?.id]);

  // ── Handlers ──
  const handleCopyOrgCode = () => {
    if (!user?.orgCode) return;
    navigator.clipboard.writeText(user.orgCode);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  // Live Bulk CSV/Excel Department Validation
  const managerBulkDeptEval = useMemo(() => {
    const activeRows = managerCsvPreviewRows.filter(r => r.isValid || r.isExistingDuplicate);
    if (activeRows.length === 0) return { valid: true };
    return evaluateBulkDepartments({
      rows: activeRows,
      org: orgProfile || user,
    });
  }, [managerCsvPreviewRows, orgProfile, user]);

  const stakeholderBulkDeptEval = useMemo(() => {
    const activeRows = csvPreviewRows.filter(r => r.isValid || r.isExistingDuplicate);
    if (activeRows.length === 0) return { valid: true };
    return evaluateBulkDepartments({
      rows: activeRows,
      org: orgProfile || user,
    });
  }, [csvPreviewRows, orgProfile, user]);

  const eligibleMatchedManagerRows = useMemo(
    () =>
      managerCsvPreviewRows.filter(
        r => (r.isValid || r.isExistingDuplicate) && isDepartmentAllowedForRow(r, orgProfile || user)
      ),
    [managerCsvPreviewRows, orgProfile, user]
  );

  const eligibleMatchedStakeholderRows = useMemo(
    () =>
      csvPreviewRows.filter(
        r => (r.isValid || r.isExistingDuplicate) && isDepartmentAllowedForRow(r, orgProfile || user)
      ),
    [csvPreviewRows, orgProfile, user]
  );

  // Invite Campaign Manager (Option B: Invite Link)
  const validateInviteManager = () => {
    const errs = {};
    const trimmedName = inviteManagerForm.fullName.trim();
    if (!trimmedName) {
      errs.fullName = 'Full Name is required.';
    } else if (/@/.test(trimmedName) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedName)) {
      errs.fullName = 'Please enter the manager’s full name (not an email address).';
    }
    if (!inviteManagerForm.email.trim()) {
      errs.email = 'Official Email is required.';
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inviteManagerForm.email.trim())) {
      errs.email = 'Enter a valid email address.';
    } else {
      const chk = validateOrgEmailDomain(
        inviteManagerForm.email.trim(),
        orgProfile?.domain || user?.domain,
        orgProfile?.name || user?.orgName
      );
      if (!chk.valid) {
        errs.email = chk.error;
      }
    }
    if (!inviteManagerForm.department.trim()) {
      errs.department = 'Department is required.';
    } else {
      const deptEval = evaluateManualDepartment({
        department: inviteManagerForm.department.trim(),
        org: orgProfile || user,
        managers,
        stakeholders,
      });
      if (!deptEval.valid) {
        errs.department = deptEval.error;
      }
    }
    if (!inviteManagerForm.designation.trim()) errs.designation = 'Designation is required.';

    const phoneClean = (inviteManagerForm.phone || '').trim().replace(/\D/g, '');
    if (!phoneClean) {
      errs.phone = 'Contact number is required.';
    } else if (!/^[0-9]{10}$/.test(phoneClean)) {
      errs.phone = 'Contact number must be exactly 10 digits and a number.';
    }
    return errs;
  };

  const handleInviteManager = async e => {
    e.preventDefault();
    const errs = validateInviteManager();
    if (Object.keys(errs).length > 0) {
      setInviteManagerErrors(errs);
      return;
    }
    setInviteManagerErrors({});
    setInvitingManager(true);
    try {
      const res = await api.post('/members/managers', {
        ...inviteManagerForm,
        phone: inviteManagerForm.phone.trim().replace(/\D/g, '')
      });
      showToast(res.message, res.realEmailStatus === 'FAILED' ? 'error' : 'success');
      setShowInviteManagerModal(false);
      setInviteManagerForm({ fullName: '', email: '', department: '', designation: '', phone: '' });
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setInvitingManager(false);
    }
  };

  // Bulk Manager CSV Handlers
  const openBulkManagerCsvModal = () => {
    setManagerCsvRawText('');
    setManagerCsvPreviewRows([]);
    setManagerUploadedFileName('');
    setShowBulkManagerCsvModal(true);
  };

  const closeBulkManagerCsvModal = () => {
    setShowBulkManagerCsvModal(false);
    setManagerCsvRawText('');
    setManagerCsvPreviewRows([]);
    setManagerUploadedFileName('');
  };

  const handleManagerCsvTextChange = text => {
    setManagerCsvRawText(text);
    const parsed = parseManagerCsvText(text, managers, orgProfile || user);
    setManagerCsvPreviewRows(parsed);
    return parsed;
  };

  const handleManagerCsvFileUpload = e => {
    const file = e.target.files?.[0];
    if (!file) return;
    setManagerUploadedFileName(file.name);
    const applyParsedAndNotify = csvText => {
      const parsed = handleManagerCsvTextChange(csvText);
      const bulkEval = evaluateBulkDepartments({
        rows: parsed.filter(r => r.isValid || r.isExistingDuplicate),
        org: orgProfile || user,
      });
      if (!bulkEval.valid) {
        showToast(bulkEval.error, 'error');
      } else {
        showToast(`Loaded ${file.name} successfully.`);
      }
    };
    const isExcel = /\.(xlsx|xls)$/i.test(file.name);
    if (isExcel) {
      const reader = new FileReader();
      reader.onload = evt => {
        try {
          const data = new Uint8Array(evt.target?.result);
          const workbook = XLSX.read(data, { type: 'array' });
          const firstSheetName = workbook.SheetNames[0];
          const worksheet = workbook.Sheets[firstSheetName];
          const csvText = XLSX.utils.sheet_to_csv(worksheet);
          applyParsedAndNotify(csvText);
        } catch (err) {
          console.error('Excel parse error:', err);
          showToast('Failed to parse Excel file. Please ensure it is a valid .xlsx or .xls file.', 'error');
        }
      };
      reader.readAsArrayBuffer(file);
    } else {
      const reader = new FileReader();
      reader.onload = evt => {
        const content = evt.target?.result || '';
        applyParsedAndNotify(String(content));
      };
      reader.readAsText(file);
    }
    e.target.value = '';
  };

  const handleDownloadSampleManagerCsv = () => {
    const headerOnlyCsv = 'Full Name,Phone Number,Official Email,Department,Designation\n';
    const blob = new Blob([headerOnlyCsv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'potentpolicy_campaign_managers_template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadSampleManagerExcel = () => {
    try {
      const data = [
        ['Full Name', 'Phone Number', 'Official Email', 'Department', 'Designation'],
      ];
      const ws = XLSX.utils.aoa_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'CampaignManagers');
      XLSX.writeFile(wb, 'potentpolicy_campaign_managers_template.xlsx');
    } catch (err) {
      console.error('Excel export error:', err);
      showToast('Error generating Excel sample file.', 'error');
    }
  };

  const executeManagerBulkImport = async (rowsToSend, mode = 'ignore_duplicates') => {
    if (!rowsToSend || rowsToSend.length === 0) {
      showToast('No manager rows selected to import.', 'error');
      return;
    }
    const overwriteManagerEmails =
      mode === 'overwrite'
        ? new Set(rowsToSend.map(r => String(r.email || '').toLowerCase().trim()).filter(Boolean))
        : null;
    const deptEval = evaluateBulkDepartments({
      rows: rowsToSend,
      org: orgProfile || user,
      managers,
      stakeholders,
      overwriteManagerEmails,
    });
    if (!deptEval.valid) {
      showToast(deptEval.error, 'error');
      return;
    }
    setImportingManagerCsv(true);
    try {
      const res = await api.post('/members/managers/bulk', {
        managers: rowsToSend,
        mode,
      });
      if ((res.importedCount || 0) === 0 && (res.updatedCount || 0) === 0) {
        const firstErr = res.errors && res.errors.length > 0 ? ` ${res.errors[0]}` : '';
        showToast(`${res.message}${firstErr}`, 'error');
      } else {
        showToast(res.message);
        setBulkDupPrompt(null);
        closeBulkManagerCsvModal();
        refreshAllData(true);
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setImportingManagerCsv(false);
    }
  };

  const handleConfirmManagerCsvImport = async () => {
    const hasUnknownDepts = (managerBulkDeptEval.unknownDepts?.length || 0) > 0;
    if (!managerBulkDeptEval.valid && !hasUnknownDepts) {
      showToast(managerBulkDeptEval.error, 'error');
      return;
    }

    const targetRows = hasUnknownDepts
      ? eligibleMatchedManagerRows
      : managerCsvPreviewRows.filter(r => r.isValid || r.isExistingDuplicate);

    const newRows = targetRows.filter(r => r.isValid);
    const existingDupRows = targetRows.filter(r => r.isExistingDuplicate);
    const batchDupCount = managerCsvPreviewRows.filter(r => r.isBatchDuplicate).length;

    if (newRows.length === 0 && existingDupRows.length === 0) {
      showToast(
        hasUnknownDepts
          ? 'No eligible manager rows with allowed departments found to import.'
          : 'No valid manager rows found to import. Please check errors in the preview table.',
        'error'
      );
      return;
    }

    const matchedDeptEval = evaluateBulkDepartments({ rows: targetRows, org: orgProfile || user });
    if (!matchedDeptEval.valid) {
      showToast(matchedDeptEval.error, 'error');
      return;
    }

    if (existingDupRows.length > 0) {
      setBulkDupPrompt({
        entity: 'managers',
        newRows,
        existingDupRows,
        batchDupCount,
      });
      return;
    }
    await executeManagerBulkImport(newRows, 'ignore_duplicates');
  };

  // Open Edit Manager Modal
  const openEditManager = m => {
    setEditingManager(m);
    setEditManagerForm({
      fullName: `${m.first_name || ''} ${m.last_name || ''}`.trim(),
      email: m.email || '',
      department: resolveCanonicalDepartment(m.department || '', orgProfile || user || {}).canonical || '',
      designation: m.designation || '',
      phone: m.phone || '',
    });
    setShowEditManagerModal(true);
  };

  const handleSaveEditManager = async e => {
    e.preventDefault();
    if (!editingManager?.id) return;
    const cleanDept = (editManagerForm.department || '').trim();
    if (!cleanDept) {
      showToast('Department is required.', 'error');
      return;
    }
    const cleanPhone = (editManagerForm.phone || '').trim();
    if (cleanPhone && !/^\d{10}$/.test(cleanPhone)) {
      showToast('Contact number must be a valid 10-digit number.', 'error');
      return;
    }
    const deptEval = evaluateManualDepartment({
      department: cleanDept,
      org: orgProfile || user,
    });
    if (!deptEval.valid) {
      showToast(deptEval.error, 'error');
      return;
    }
    try {
      const res = await api.put(`/members/managers/${editingManager.id}`, {
        ...editManagerForm,
        department: deptEval.canonicalDepartment || cleanDept,
        phone: cleanPhone,
      });
      showToast(res.message);
      setShowEditManagerModal(false);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleToggleManagerStatus = async m => {
    if (!m.id) {
      showToast('Pending invitation has not been registered yet.', 'error');
      return;
    }
    const nextStatus = m.status === 'inactive' ? 'ACTIVE' : 'INACTIVE';
    const actionLabel = nextStatus === 'INACTIVE' ? 'Deactivate' : 'Activate';
    if (
      !window.confirm(
        `${actionLabel} Campaign Manager "${m.first_name} ${m.last_name}"? Their historical campaigns and feedback submissions will remain intact.`
      )
    ) {
      return;
    }
    try {
      const res = await api.patch(`/members/managers/${m.id}/status`, { status: nextStatus });
      showToast(res.message);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleCopyManagerInviteLink = m => {
    const token = m.token;
    if (!token) {
      showToast('Invitation token not available for this manager.', 'error');
      return;
    }
    const url = `${window.location.origin}/activate-manager?token=${token}`;
    navigator.clipboard.writeText(url);
    showToast('Manager activation link copied to clipboard!');
  };

  const handleResendManagerInvite = async m => {
    const inviteId = m.invitation_id || m.id || m.email;
    if (!inviteId) return;
    setResendingInviteEmail(m.email);
    try {
      const res = await api.post(`/members/managers/invitations/${encodeURIComponent(inviteId)}/resend`, {
        email: m.email
      });
      showToast(res.message, res.realEmailStatus === 'FAILED' ? 'error' : 'success');
      refreshAllData();
    } catch (err) {
      const msg = err.data?.error || err.message || '';
      showToast(msg.includes('404') ? `Pending invitation record for ${m.email} not found in this organisation.` : msg, 'error');
    } finally {
      setResendingInviteEmail(null);
    }
  };

  const handleRevokeManagerInvite = async m => {
    const inviteId = m.invitation_id || m.id || m.email;
    if (!inviteId) return;
    if (
      !window.confirm(
        `Revoke and cancel the pending invitation for "${m.full_name}" (${m.email})?`
      )
    ) {
      return;
    }
    try {
      const res = await api.delete(`/members/managers/invitations/${encodeURIComponent(inviteId)}?email=${encodeURIComponent(m.email)}`);
      showToast(res.message);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleDeleteManager = async m => {
    if (!m.id) return;
    const isUnregistered = String(m.status || '').toLowerCase() === 'not_registered';
    const confirmMsg = isUnregistered
      ? `Are you sure you want to remove unregistered Campaign Manager "${m.full_name}"? Their account will be permanently deleted.`
      : (m.campaigns_created_count || 0) === 0
        ? `Are you sure you want to remove Campaign Manager "${m.full_name}"? Since they have no campaigns, their account will be permanently deleted.`
        : `Are you sure you want to remove Campaign Manager "${m.full_name}"? If they have created campaigns, the account will be deactivated instead to preserve consultation audit history.`;
    if (!window.confirm(confirmMsg)) {
      return;
    }
    try {
      const res = await api.delete(`/members/managers/${m.id}`);
      showToast(res.message);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  // Open Add / Edit Stakeholder Modal
  const openAddStakeholder = () => {
    setEditingStakeholder(null);
    setStakeholderFormErrors({});
    setStakeholderForm({
      fullName: '',
      email: '',
      alternateEmail: '',
      contact: '',
      department: '',
      designation: '',
      category: 'Employee',
      customCategory: '',
      employeeId: '',
      status: 'Active',
      notes: '',
    });
    setShowStakeholderModal(true);
  };

  const openEditStakeholder = s => {
    setEditingStakeholder(s);
    setStakeholderFormErrors({});
    const isPreset = PRESET_CATEGORIES.includes(s.category);
    const orgDomain = (orgProfile?.domain || user?.domain || '').toLowerCase().trim().replace(/^@/, '');
    const storedEmail = (s.email || '').trim();
    const storedAlt = (s.alternate_email || '').trim();
    const storedEmailDomain = storedEmail.toLowerCase().split('@')[1] || '';
    const matchesOrgDomain =
      Boolean(orgDomain) &&
      (storedEmailDomain === orgDomain || storedEmailDomain.endsWith(`.${orgDomain}`));
    const isCustomerPersonalPrimary =
      (s.category || '').trim().toLowerCase() === 'customer' &&
      !storedAlt &&
      Boolean(storedEmail) &&
      !matchesOrgDomain;

    setStakeholderForm({
      fullName: `${s.first_name || ''} ${s.last_name || ''}`.trim(),
      email: isCustomerPersonalPrimary ? '' : storedEmail,
      alternateEmail: isCustomerPersonalPrimary ? storedEmail : storedAlt,
      contact: s.contact || '',
      department: resolveCanonicalDepartment(s.department || '', orgProfile || user || {}).canonical || '',
      designation: s.designation || '',
      category: isPreset ? s.category : 'CUSTOM',
      customCategory: isPreset ? '' : s.category || '',
      employeeId: s.employee_id || '',
      status:
        s.status === 'inactive'
          ? 'Inactive'
          : s.status === 'not_registered'
          ? 'Not Registered'
          : 'Active',
      notes: s.notes || '',
    });
    setShowStakeholderModal(true);
  };

  const validateStakeholder = () => {
    const errors = {};
    const orgDomain = orgProfile?.domain || user?.domain;
    const orgName = orgProfile?.name || user?.orgName;
    const name = (stakeholderForm.fullName || '').trim();
    const email = (stakeholderForm.email || '').trim();
    const altEmail = (stakeholderForm.alternateEmail || '').trim();
    const phone = (stakeholderForm.contact || '').trim();
    const isExternal = ['Customer', 'Supplier', 'External Partner', 'Other'].includes(stakeholderForm.category);

    if (!name) {
      errors.fullName = 'Full Name is required.';
    } else if (name.length < 2) {
      errors.fullName = 'Full Name must be at least 2 characters.';
    }

    const cleanEmpId = (stakeholderForm.employeeId || '').trim();
    const editingId = editingStakeholder?.id;
    const resolvedCategory =
      stakeholderForm.category === 'CUSTOM'
        ? (stakeholderForm.customCategory || '').trim()
        : (stakeholderForm.category || '').trim();
    const isCustomer = resolvedCategory.toLowerCase() === 'customer';
    const primaryEmailCandidate = (email || (isCustomer ? altEmail : '')).toLowerCase();

    if (isCustomer) {
      if (!email && !altEmail) {
        errors.alternateEmail = 'Please enter an email address for the customer.';
      }
      if (email) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          errors.email = 'Please enter a valid email address.';
        } else {
          const chk = validateOrgEmailDomain(email, orgDomain, orgName, resolvedCategory);
          if (!chk.valid) {
            errors.email = chk.error;
          } else {
            const dupEmailRow = stakeholders.find(
              s => s.id !== editingId && (s.email || '').toLowerCase().trim() === email.toLowerCase()
            );
            if (dupEmailRow) {
              errors.email = `A stakeholder with this email already exists (${dupEmailRow.name || dupEmailRow.email}).`;
            }
          }
        }
      }
    } else if (!email) {
      errors.email = 'Official work email is required.';
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.email = 'Please enter a valid email address.';
    } else {
      const chk = validateOrgEmailDomain(email, orgDomain, orgName, resolvedCategory);
      if (!chk.valid) {
        errors.email = chk.error;
      } else {
        const dupEmailRow = stakeholders.find(
          s => s.id !== editingId && (s.email || '').toLowerCase().trim() === email.toLowerCase()
        );
        if (dupEmailRow) {
          errors.email = `A stakeholder with this official email already exists (${dupEmailRow.name || dupEmailRow.email}).`;
        }
      }
    }

    if (!cleanEmpId) {
      errors.employeeId = 'Employee / Stakeholder ID is required.';
    } else {
      const dupIdRow = stakeholders.find(
        s => s.id !== editingId && (s.employee_id || '').toUpperCase().trim() === cleanEmpId.toUpperCase()
      );
      if (dupIdRow) {
        errors.employeeId = `Stakeholder ID "${cleanEmpId}" is already assigned to ${dupIdRow.name || dupIdRow.email}.`;
      }
    }

    if (altEmail) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(altEmail)) {
        errors.alternateEmail = isCustomer
          ? 'Please enter a valid email address.'
          : 'Please enter a valid alternate email address.';
      } else if (email && altEmail.toLowerCase() === email.toLowerCase()) {
        errors.alternateEmail = 'Both email addresses cannot be identical.';
      } else if (isCustomer && !email) {
        const dupAltRow = stakeholders.find(
          s => s.id !== editingId && (s.email || '').toLowerCase().trim() === primaryEmailCandidate
        );
        if (dupAltRow) {
          errors.alternateEmail = `A stakeholder with this email already exists (${dupAltRow.name || dupAltRow.email}).`;
        }
      } else if (!isCustomer) {
        const altChk = validateOrgEmailDomain(altEmail, orgDomain, orgName);
        if (!altChk.valid) {
          errors.alternateEmail = altChk.error;
        }
      }
    }

    if (!phone) {
      errors.contact = 'Contact number is required.';
    } else {
      const cleanPhone = phone.replace(/[\s\-\(\)\+]/g, '');
      const digits10 = cleanPhone.length === 12 && cleanPhone.startsWith('91') ? cleanPhone.slice(2) : cleanPhone;
      if (!/^\d{10}$/.test(digits10)) {
        errors.contact = 'Contact number must be a valid 10-digit phone number.';
      }
    }

    if (!isExternal) {
      if (!stakeholderForm.department?.trim()) {
        errors.department = 'Department is required for internal stakeholders.';
      }
      if (!stakeholderForm.designation?.trim()) {
        errors.designation = 'Designation is required for internal stakeholders.';
      }
    }

    if (!errors.department && stakeholderForm.department?.trim()) {
      const deptEval = evaluateManualDepartment({
        department: stakeholderForm.department.trim(),
        category: resolvedCategory,
        org: orgProfile || user,
        managers,
        stakeholders,
        excludeStakeholderId: editingId || null,
      });
      if (!deptEval.valid) {
        errors.department = deptEval.error;
      }
    }

    if (stakeholderForm.category === 'CUSTOM' && !stakeholderForm.customCategory?.trim()) {
      errors.customCategory = 'Please specify the custom category name.';
    }

    return errors;
  };

  const handleSaveStakeholder = async e => {
    e.preventDefault();
    if (savingStakeholder) return;
    const errors = validateStakeholder();
    if (Object.keys(errors).length > 0) {
      setStakeholderFormErrors(errors);
      showToast('Please correct the highlighted form errors before saving.', 'error');
      return;
    }
    setStakeholderFormErrors({});

    const resolvedCategory =
      stakeholderForm.category === 'CUSTOM'
        ? stakeholderForm.customCategory.trim() || 'Other'
        : stakeholderForm.category;
    const isCustomer = resolvedCategory.toLowerCase() === 'customer';
    const rawWorkEmail = stakeholderForm.email.trim();
    const rawGeneralEmail = stakeholderForm.alternateEmail.trim();
    const primaryEmail = rawWorkEmail || (isCustomer ? rawGeneralEmail : '');
    const secondaryAltEmail = rawWorkEmail ? rawGeneralEmail : '';

    const payload = {
      fullName: stakeholderForm.fullName.trim(),
      email: primaryEmail,
      alternateEmail: secondaryAltEmail,
      contact: stakeholderForm.contact.trim(),
      department: stakeholderForm.department.trim(),
      designation: stakeholderForm.designation.trim(),
      category: resolvedCategory,
      employeeId: stakeholderForm.employeeId.trim(),
      notes: stakeholderForm.notes,
    };

    setSavingStakeholder(true);
    try {
      if (editingStakeholder) {
        const res = await api.put(`/members/stakeholders/${editingStakeholder.id}`, payload);
        showToast(res.message);
      } else {
        const res = await api.post('/members/stakeholders', payload);
        showToast(res.message);
      }
      setShowStakeholderModal(false);
      refreshAllData();
    } catch (err) {
      showToast(err.data?.error || err.response?.data?.error || err.message, 'error');
    } finally {
      setSavingStakeholder(false);
    }
  };

  const handleToggleStakeholderDeliveryMode = async (s, nextMode) => {
    if (updatingDeliveryId === s.id) return;
    setUpdatingDeliveryId(s.id);
    try {
      const res = await api.patch(`/members/stakeholders/${s.id}/delivery-mode`, {
        deliveryMode: nextMode,
      });
      setStakeholders(prev =>
        prev.map(item =>
          item.id === s.id
            ? { ...item, email_delivery_mode: res.emailDeliveryMode || nextMode }
            : item
        )
      );
      showToast(res.message);
    } catch (err) {
      showToast(err.data?.error || err.response?.data?.error || err.message || 'Failed to update delivery preference.', 'error');
    } finally {
      setUpdatingDeliveryId(null);
    }
  };

  const handleBulkStakeholderDeliveryMode = async nextMode => {
    if (bulkUpdatingDelivery || filteredStakeholders.length === 0) return;
    const isFiltered = filteredStakeholders.length < stakeholders.length;
    const targetIds = filteredStakeholders.map(s => s.id);
    setBulkUpdatingDelivery(true);
    try {
      const payload = isFiltered
        ? { deliveryMode: nextMode, stakeholderIds: targetIds }
        : { deliveryMode: nextMode };
      const res = await api.patch('/members/stakeholders/bulk-delivery-mode', payload);
      const appliedMode = res.emailDeliveryMode || nextMode;
      const targetSet = isFiltered ? new Set(targetIds) : null;
      setStakeholders(prev =>
        prev.map(item =>
          !targetSet || targetSet.has(item.id)
            ? { ...item, email_delivery_mode: appliedMode }
            : item
        )
      );
      showToast(res.message);
    } catch (err) {
      showToast(
        err.data?.error || err.response?.data?.error || err.message || 'Failed to update delivery preference for stakeholders.',
        'error'
      );
    } finally {
      setBulkUpdatingDelivery(false);
    }
  };

  const handleSendStakeholderInvite = async s => {
    if (sendingInviteId === s.id) return;
    setSendingInviteId(s.id);
    try {
      const res = await api.post(`/members/stakeholders/${s.id}/send-invite`);
      setStakeholders(prev =>
        prev.map(item =>
          item.id === s.id
            ? {
                ...item,
                invite_sent_at: new Date().toISOString(),
                invite_potentmail_status: res.potentmailStatus || 'SENT',
                invite_real_email_status: res.realEmailStatus || item.invite_real_email_status,
                invite_real_email_error: res.realEmailError || null,
              }
            : item
        )
      );
      showToast(res.message, res.realEmailStatus === 'FAILED' ? 'error' : 'success');
      refreshAllData(true);
    } catch (err) {
      showToast(err.data?.error || err.response?.data?.error || err.message || 'Failed to send invite.', 'error');
    } finally {
      setSendingInviteId(null);
    }
  };

  const handleBulkSendStakeholderInvites = async () => {
    const targetIds = effectiveSelectedShIds.filter(id => {
      const rec = stakeholders.find(s => s.id === id);
      return rec && rec.status === 'not_registered';
    });
    if (targetIds.length === 0 || sendingBulkInvites) return;
    setSendingBulkInvites(true);
    try {
      const res = await api.post('/members/stakeholders/bulk-send-invite', { stakeholderIds: targetIds });
      showToast(res.message, (res.realEmailFailedCount || 0) > 0 ? 'error' : 'success');
      refreshAllData(true);
    } catch (err) {
      showToast(err.data?.error || err.response?.data?.error || err.message || 'Failed to dispatch invites.', 'error');
    } finally {
      setSendingBulkInvites(false);
    }
  };

  const handleSendInviteToAllUnregistered = async () => {
    const targetIds = stakeholders
      .filter(s => s.status === 'not_registered')
      .map(s => s.id);
    if (targetIds.length === 0) {
      showToast('Invites can only be sent to unregistered stakeholders.', 'error');
      return;
    }
    if (sendingBulkInvites) return;
    setSendingBulkInvites(true);
    try {
      const res = await api.post('/members/stakeholders/bulk-send-invite', { stakeholderIds: targetIds });
      showToast(res.message, (res.realEmailFailedCount || 0) > 0 ? 'error' : 'success');
      refreshAllData(true);
    } catch (err) {
      showToast(err.data?.error || err.response?.data?.error || err.message || 'Failed to dispatch invites.', 'error');
    } finally {
      setSendingBulkInvites(false);
    }
  };

  const handleToggleStakeholderStatus = async s => {
    if (s.status === 'not_registered') {
      showToast('Cannot activate: Stakeholder is not registered yet. They must first verify enrollment via the confirmation email and organisation code.', 'error');
      return;
    }
    const nextActive = s.status !== 'active';
    const verb = nextActive ? 'Activate' : 'Deactivate';
    if (
      !window.confirm(
        `${verb} stakeholder "${s.first_name} ${s.last_name}"? ${
          nextActive
            ? 'They will appear again in the selectable list for new consultations.'
            : 'They will not appear in new consultation pickers, while retaining all historical campaign participation and feedback records.'
        }`
      )
    ) {
      return;
    }
    try {
      const res = await api.patch(`/members/stakeholders/${s.id}/status`, { isActive: nextActive });
      showToast(res.message);
      refreshAllData();
    } catch (err) {
      showToast(err.response?.data?.error || err.message, 'error');
    }
  };

  const handleDeleteStakeholder = async s => {
    if (deletingShId === s.id) return;
    const isNotRegistered = String(s.status || '').toLowerCase() === 'not_registered';
    const confirmMsg = isNotRegistered
      ? `Delete unregistered stakeholder "${s.first_name} ${s.last_name}" from the directory? Since this user has not registered yet, their record will be permanently deleted.`
      : `Delete stakeholder "${s.first_name} ${s.last_name}" from the directory? Past consultation participation and submitted feedback records will remain preserved.`;
    if (!window.confirm(confirmMsg)) {
      return;
    }
    setDeletingShId(s.id);
    try {
      const res = await api.delete(`/members/stakeholders/${s.id}`);
      if (res?.deactivated) {
        setStakeholders(prev =>
          prev.map(item => (item.id === s.id ? { ...item, is_active: false, status: 'inactive' } : item))
        );
      } else {
        setStakeholders(prev => prev.filter(item => item.id !== s.id));
        setSelectedShIds(prev => prev.filter(id => id !== s.id));
      }
      showToast(res.message || 'Stakeholder deleted successfully.');
      refreshAllData(true);
    } catch (err) {
      showToast(err.data?.error || err.response?.data?.error || err.message || 'Failed to delete stakeholder.', 'error');
    } finally {
      setDeletingShId(null);
    }
  };

  // Multi-Select & Bulk Delete Handlers (Stakeholders + Managers)
  const toggleSelectStakeholder = id => {
    setSelectedShIds(prev => {
      const visibleIdSet = new Set(filteredStakeholders.map(s => s.id));
      const scoped = prev.filter(item => visibleIdSet.has(item));
      return scoped.includes(id) ? scoped.filter(item => item !== id) : [...scoped, id];
    });
  };

  const toggleSelectAllFilteredStakeholders = () => {
    const visibleIds = filteredStakeholders.map(s => s.id);
    if (visibleIds.length === 0) return;
    const allSelected = visibleIds.every(id => effectiveSelectedShIds.includes(id));
    if (allSelected) {
      setSelectedShIds(prev => prev.filter(id => !visibleIds.includes(id)));
    } else {
      // Strictly select only the currently filtered cohort
      setSelectedShIds(visibleIds);
    }
  };

  const toggleSelectManager = rowKey => {
    setSelectedManagerKeys(prev => {
      const visibleKeySet = new Set(filteredManagers.filter(m => m.id !== user?.id).map(getManagerRowKey));
      const scoped = prev.filter(k => visibleKeySet.has(k));
      return scoped.includes(rowKey) ? scoped.filter(k => k !== rowKey) : [...scoped, rowKey];
    });
  };

  const toggleSelectAllFilteredManagers = () => {
    const selectableKeys = filteredManagers.filter(m => m.id !== user?.id).map(getManagerRowKey);
    if (selectableKeys.length === 0) return;
    const allSelected = selectableKeys.every(k => effectiveSelectedManagerKeys.includes(k));
    if (allSelected) {
      setSelectedManagerKeys(prev => prev.filter(k => !selectableKeys.includes(k)));
    } else {
      // Strictly select only the currently filtered managers
      setSelectedManagerKeys(selectableKeys);
    }
  };

  const handleDeactivateAllBeforeDelete = async () => {
    if (!bulkDeleteConfirm || bulkDeleteConfirm.mode !== 'all') return;
    setBulkDeleting(true);
    try {
      const endpoint =
        bulkDeleteConfirm.entity === 'stakeholders'
          ? '/members/stakeholders/bulk-delete'
          : '/members/managers/bulk-delete';
      const res = await api.post(endpoint, { deleteAll: true, action: 'deactivate_all' });
      const fallbackMsg =
        bulkDeleteConfirm.entity === 'stakeholders'
          ? 'All stakeholders have been deactivated successfully.'
          : 'All campaign managers have been deactivated successfully.';
      const successMsg = res?.message || fallbackMsg;
      showToast(successMsg);
      refreshAllData(true);
      setBulkDeleteConfirm(prev => (
        prev
          ? { ...prev, step: 'delete', deactivateSuccessMsg: successMsg }
          : null
      ));
    } catch (err) {
      showToast(err.message || 'Failed to deactivate records.', 'error');
    } finally {
      setBulkDeleting(false);
    }
  };

  const handleConfirmBulkDelete = async () => {
    if (!bulkDeleteConfirm) return;
    setBulkDeleting(true);
    try {
      if (bulkDeleteConfirm.entity === 'stakeholders') {
        const payload = bulkDeleteConfirm.mode === 'all'
          ? { deleteAll: true, action: 'delete_all' }
          : { ids: effectiveSelectedShIds };
        const res = await api.post('/members/stakeholders/bulk-delete', payload);
        showToast(res.message);
        setSelectedShIds([]);
      } else {
        const userIds = [];
        const invitationIds = [];
        if (bulkDeleteConfirm.mode !== 'all') {
          for (const key of effectiveSelectedManagerKeys) {
            if (key.startsWith('user:')) userIds.push(parseInt(key.slice(5), 10));
            else if (key.startsWith('invite:')) invitationIds.push(parseInt(key.slice(7), 10));
          }
        }
        const payload = bulkDeleteConfirm.mode === 'all'
          ? { deleteAll: true, action: 'delete_all' }
          : { userIds, invitationIds };
        const res = await api.post('/members/managers/bulk-delete', payload);
        showToast(res.message);
        setSelectedManagerKeys([]);
      }
      setBulkDeleteConfirm(null);
      refreshAllData(true);
    } catch (err) {
      showToast(err.message || 'Bulk delete failed.', 'error');
    } finally {
      setBulkDeleting(false);
    }
  };

  // CSV / Excel Bulk Import Handlers
  const openBulkCsvModal = () => {
    setCsvRawText('');
    setCsvPreviewRows([]);
    setUploadedFileName('');
    setShowBulkCsvModal(true);
  };

  const closeBulkCsvModal = () => {
    setShowBulkCsvModal(false);
    setCsvRawText('');
    setCsvPreviewRows([]);
    setUploadedFileName('');
  };

  const handleCsvTextChange = text => {
    setCsvRawText(text);
    const parsed = parseCsvText(text, stakeholders, orgProfile || user);
    setCsvPreviewRows(parsed);
    return parsed;
  };

  const handleCsvFileUpload = e => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadedFileName(file.name);
    const applyParsedAndNotify = csvText => {
      const parsed = handleCsvTextChange(csvText);
      const bulkEval = evaluateBulkDepartments({
        rows: parsed.filter(r => r.isValid || r.isExistingDuplicate),
        org: orgProfile || user,
      });
      if (!bulkEval.valid) {
        showToast(bulkEval.error, 'error');
      } else {
        showToast(`Loaded ${file.name} successfully.`);
      }
    };
    const isExcel = /\.(xlsx|xls)$/i.test(file.name);
    if (isExcel) {
      const reader = new FileReader();
      reader.onload = evt => {
        try {
          const data = new Uint8Array(evt.target?.result);
          const workbook = XLSX.read(data, { type: 'array' });
          const firstSheetName = workbook.SheetNames[0];
          const worksheet = workbook.Sheets[firstSheetName];
          const csvText = XLSX.utils.sheet_to_csv(worksheet);
          applyParsedAndNotify(csvText);
        } catch (err) {
          console.error('Excel parse error:', err);
          showToast('Failed to parse Excel file. Please ensure it is a valid .xlsx or .xls file.', 'error');
        }
      };
      reader.readAsArrayBuffer(file);
    } else {
      const reader = new FileReader();
      reader.onload = evt => {
        const content = evt.target?.result || '';
        applyParsedAndNotify(String(content));
      };
      reader.readAsText(file);
    }
    e.target.value = '';
  };

  const handleDownloadSampleCsv = () => {
    const headerOnlyCsv =
      'Full Name,Email id,Alternate Email Address,Contact Number,Department,Designation,Employee / Stakeholder ID,Stakeholder Category\n';
    const blob = new Blob([headerOnlyCsv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'potentpolicy_stakeholders_template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadSampleExcel = () => {
    try {
      const data = [
        ['Full Name', 'Email id', 'Alternate Email Address', 'Contact Number', 'Department', 'Designation', 'Employee / Stakeholder ID', 'Stakeholder Category'],
      ];
      const ws = XLSX.utils.aoa_to_sheet(data);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Stakeholders');
      XLSX.writeFile(wb, 'potentpolicy_stakeholders_template.xlsx');
    } catch (err) {
      console.error('Excel export error:', err);
      showToast('Error generating Excel sample file.', 'error');
    }
  };

  const executeStakeholderBulkImport = async (rowsToSend, mode = 'ignore_duplicates') => {
    if (!rowsToSend || rowsToSend.length === 0) {
      showToast('No stakeholder rows selected to import.', 'error');
      return;
    }
    const overwriteStakeholderIds =
      mode === 'overwrite'
        ? new Set(
            stakeholders
              .filter(s => {
                const emailSet = new Set(rowsToSend.map(r => String(r.email || '').toLowerCase().trim()));
                const empSet = new Set(rowsToSend.map(r => String(r.employeeId || '').toUpperCase().trim()).filter(Boolean));
                return emailSet.has(String(s.email || '').toLowerCase().trim()) || empSet.has(String(s.employee_id || '').toUpperCase().trim());
              })
              .map(s => Number(s.id))
          )
        : null;
    const deptEval = evaluateBulkDepartments({
      rows: rowsToSend,
      org: orgProfile || user,
      managers,
      stakeholders,
      overwriteStakeholderIds,
    });
    if (!deptEval.valid) {
      showToast(deptEval.error, 'error');
      return;
    }
    setImportingCsv(true);
    try {
      const res = await api.post('/members/stakeholders/bulk', {
        stakeholders: rowsToSend,
        mode,
      });
      if ((res.importedCount || 0) === 0 && (res.updatedCount || 0) === 0) {
        const firstErr = res.errors && res.errors.length > 0 ? ` ${res.errors[0]}` : '';
        showToast(`${res.message}${firstErr}`, 'error');
      } else {
        showToast(res.message);
        setBulkDupPrompt(null);
        closeBulkCsvModal();
        refreshAllData(true);
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setImportingCsv(false);
    }
  };

  const handleConfirmCsvImport = async () => {
    const hasUnknownDepts = (stakeholderBulkDeptEval.unknownDepts?.length || 0) > 0;
    if (!stakeholderBulkDeptEval.valid && !hasUnknownDepts) {
      showToast(stakeholderBulkDeptEval.error, 'error');
      return;
    }

    const targetRows = hasUnknownDepts
      ? eligibleMatchedStakeholderRows
      : csvPreviewRows.filter(r => r.isValid || r.isExistingDuplicate);

    const newRows = targetRows.filter(r => r.isValid);
    const existingDupRows = targetRows.filter(r => r.isExistingDuplicate);
    const batchDupCount = csvPreviewRows.filter(r => r.isBatchDuplicate).length;

    if (csvPreviewRows.length === 0) {
      showToast('No valid stakeholder rows found to import.', 'error');
      return;
    }
    if (newRows.length === 0 && existingDupRows.length === 0) {
      showToast(
        hasUnknownDepts
          ? 'No eligible stakeholder rows with allowed departments found to import.'
          : 'All uploaded rows are repeated inside the uploaded file and cannot be imported.',
        'error'
      );
      return;
    }

    const matchedDeptEval = evaluateBulkDepartments({ rows: targetRows, org: orgProfile || user });
    if (!matchedDeptEval.valid) {
      showToast(matchedDeptEval.error, 'error');
      return;
    }

    if (existingDupRows.length > 0) {
      setBulkDupPrompt({
        entity: 'stakeholders',
        newRows,
        existingDupRows,
        batchDupCount,
      });
      return;
    }
    await executeStakeholderBulkImport(newRows, 'ignore_duplicates');
  };

  // Campaign Questions Helpers
  const handleAddQuestion = () => {
    setCampaignForm(p => ({ ...p, questions: [...p.questions, ''] }));
  };

  const handleRemoveQuestion = idx => {
    if (campaignForm.questions.length <= 1) return;
    setCampaignForm(p => ({ ...p, questions: p.questions.filter((_, i) => i !== idx) }));
  };

  const handleQuestionChange = (idx, val) => {
    const updated = [...campaignForm.questions];
    updated[idx] = val;
    setCampaignForm(p => ({ ...p, questions: updated }));
  };

  // Create Campaign (with Integrated Stakeholder Selection)
  const handleCreateCampaign = async e => {
    e.preventDefault();
    try {
      const formattedQuestions = campaignForm.questions
        .filter(q => q.trim().length > 0)
        .map(q => ({ text: q }));

      await api.post('/campaigns', {
        title: campaignForm.title,
        description: campaignForm.description,
        objectives: campaignForm.objectives,
        openingDate: campaignForm.openingDate,
        closingDate: campaignForm.closingDate,
        questions: formattedQuestions,
        stakeholderIds: createSelectedShIds,
      });

      showToast(
        `Campaign created with ${createSelectedShIds.length} assigned stakeholder(s).`
      );
      setCampaignForm({
        title: '',
        description: '',
        objectives: '',
        openingDate: '',
        closingDate: '',
        questions: [''],
      });
      setCreateSelectedShIds([]);
      setActiveView('my_campaigns');
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  // Open Campaign Details & Stakeholder Participation Status Modal
  const openCampaignDetails = async (campId, allowDeleted = false) => {
    setLoadingCampaignDetails(true);
    setShowCampaignDetailsModal(true);
    try {
      const res = await api.get(`/campaigns/${campId}${allowDeleted ? '?allowDeleted=true' : ''}`);
      setCampaignDetails(res);
      setLoadingCampaignDetails(false);
    } catch (err) {
      setLoadingCampaignDetails(false);
      showToast(err.message, 'error');
    }
  };

  // Campaign Wizard Draft & Publish Handlers
  const handleSaveCampaignDraft = async payload => {
    setSavingCampaign(true);
    try {
      if (editingCampaign) {
        await api.put(`/campaigns/${editingCampaign.id}`, {
          ...payload,
          status: 'DRAFT',
        });
        showToast('Campaign draft updated successfully.');
      } else {
        await api.post('/campaigns', {
          ...payload,
          status: 'DRAFT',
          publishNow: false,
        });
        showToast(`Campaign saved as Draft with ${payload.stakeholderIds?.length || 0} stakeholder(s) assigned.`);
      }
      try {
        localStorage.removeItem('potentpolicy_wizard_draft_new');
        if (editingCampaign?.id) {
          localStorage.removeItem(`potentpolicy_wizard_draft_edit_${editingCampaign.id}`);
        }
      } catch (e) {}
      setEditingCampaign(null);
      setActiveView(portalMode === 'ADMIN' ? 'all_campaigns' : 'my_campaigns');
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setSavingCampaign(false);
    }
  };

  const handlePublishCampaign = async payload => {
    setSavingCampaign(true);
    try {
      let publishRes;
      if (editingCampaign) {
        await api.put(`/campaigns/${editingCampaign.id}`, payload);
        publishRes = await api.post(`/campaigns/${editingCampaign.id}/open`);
      } else {
        publishRes = await api.post('/campaigns', {
          ...payload,
          status: 'OPEN',
          publishNow: true,
        });
      }
      showToast(
        publishRes?.message || 'Campaign published successfully! Stakeholder consultation links are live.'
      );
      try {
        localStorage.removeItem('potentpolicy_wizard_draft_new');
        if (editingCampaign?.id) {
          localStorage.removeItem(`potentpolicy_wizard_draft_edit_${editingCampaign.id}`);
        }
      } catch (e) {}
      setEditingCampaign(null);
      setActiveView(portalMode === 'ADMIN' ? 'all_campaigns' : 'my_campaigns');
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setSavingCampaign(false);
    }
  };

  // Edit Campaign Modal
  const openEditCampaign = async c => {
    try {
      const res = await api.get(`/campaigns/${c.id}`);
      const fullCampaignData = {
        ...res.campaign,
        questions: res.questions,
        participants: res.participants,
      };
      setEditingCampaign(fullCampaignData);

      if (res.campaign.status === 'DRAFT') {
        setActiveView('create_campaign');
      } else {
        setCampaignForm({
          title: res.campaign.title,
          description: res.campaign.description || '',
          objectives: res.campaign.objectives || '',
          openingDate: res.campaign.opening_date ? formatIstDatePart(res.campaign.opening_date) : '',
          closingDate: res.campaign.closing_date ? formatIstDatePart(res.campaign.closing_date) : '',
          closingTime: res.campaign.closing_date ? formatIstTimePart(res.campaign.closing_date) : '',
          questions: (res.questions || []).map(q => q.question_text),
        });
        setShowEditCampaignModal(true);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleSaveEditCampaign = async e => {
    e.preventDefault();
    try {
      const formattedQuestions = campaignForm.questions
        .filter(q => q.trim().length > 0)
        .map(q => ({ text: q }));
      const combinedClosing =
        campaignForm.closingDate && campaignForm.closingTime
          ? `${campaignForm.closingDate}T${campaignForm.closingTime}`
          : campaignForm.closingDate;
      await api.put(`/campaigns/${editingCampaign.id}`, {
        title: campaignForm.title,
        description: campaignForm.description,
        objectives: campaignForm.objectives,
        openingDate: campaignForm.openingDate,
        closingDate: combinedClosing,
        questions: formattedQuestions,
      });
      showToast('Campaign updated successfully.');
      setShowEditCampaignModal(false);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  // Manage Draft Participants Modal
  const openParticipantsPicker = async c => {
    setManagingCampaign(c);
    try {
      const campDetails = await api.get(`/campaigns/${c.id}`);
      const enrolledIds = campDetails.participants.map(p => p.id);
      setSelectedStakeholderIds(enrolledIds);
      if (stakeholders.length === 0) {
        await fetchMembers();
      }
      setShowParticipantsModal(true);
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleSaveParticipants = async () => {
    try {
      await api.put(`/campaigns/${managingCampaign.id}/participants`, {
        stakeholderIds: selectedStakeholderIds,
      });
      showToast(`Assigned ${selectedStakeholderIds.length} stakeholder(s) to campaign.`);
      setShowParticipantsModal(false);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleOpenCampaign = async id => {
    if (
      !window.confirm(
        'Open this campaign? Invitation emails with campaign codes will be dispatched to all selected stakeholders.'
      )
    )
      return;
    try {
      const res = await api.post(`/campaigns/${id}/open`);
      showToast(res.message);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleResendInvitations = async id => {
    try {
      const res = await api.post(`/campaigns/${id}/resend-invitations`);
      showToast(res.message);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const handleCloseCampaign = async id => {
    if (
      !window.confirm(
        'Complete & close this campaign? No further stakeholder submissions will be accepted.'
      )
    )
      return;
    try {
      const res = await api.post(`/campaigns/${id}/close`);
      showToast(res.message);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  // Delete Campaign Modal (Drafts delete permanently; Managers send email request to Admin for Active/Completed campaigns; Admin soft-deletes)
  const openDeleteCampaignModal = c => {
    setDeletingCampaign(c);
    setDeletionReason('');
    setShowDeleteCampaignModal(true);
  };

  const handleConfirmDeleteCampaign = async e => {
    e.preventDefault();
    if (!deletingCampaign) return;
    const isDraft = deletingCampaign.status === 'DRAFT';
    const isManagerDeletionRequest = !isAdmin && (deletingCampaign.status === 'OPEN' || deletingCampaign.status === 'CLOSED');

    if (isManagerDeletionRequest) {
      setSendingDeletionRequest(true);
      try {
        const res = await api.post(`/campaigns/${deletingCampaign.id}/request-deletion`, {
          reason: deletionReason.trim(),
        });
        showToast(res.message || `Deletion request for ${deletingCampaign.campaign_code} sent to Administrator via mail.`);
        setShowDeleteCampaignModal(false);
        setDeletingCampaign(null);
        refreshAllData(true);
      } catch (err) {
        showToast(err.message || 'Failed to send deletion request.', 'error');
      } finally {
        setSendingDeletionRequest(false);
      }
      return;
    }

    try {
      const res = await api.del(
        `/campaigns/${deletingCampaign.id}`,
        isDraft ? undefined : { deletionReason: deletionReason.trim() || 'Removed via governance dashboard' }
      );
      if (res?.permanentlyDeleted) {
        setCampaigns(prev => prev.filter(item => item.id !== deletingCampaign.id));
      }
      showToast(res.message);
      setShowDeleteCampaignModal(false);
      setDeletingCampaign(null);
      refreshAllData(true);
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  // Revert Campaign Back to Draft (shared handler for analyzed immediate revert & unanalyzed discard confirmation)
  const executeRevertToDraft = async (campaign, clearHistoricalData = true) => {
    if (!campaign || revertingCampaignId || revertingMode) return;
    setRevertingCampaignId(campaign.id);
    setRevertingMode(clearHistoricalData ? 'clear' : 'keep');
    try {
      const res = await api.post(`/campaigns/${campaign.id}/revert-draft`, { clearHistoricalData });
      try {
        localStorage.removeItem(`potentpolicy_wizard_draft_edit_${campaign.id}`);
      } catch (_) {}
      showToast(res.message || 'Campaign successfully reverted back to DRAFT.', 'success');
      setShowRevertModal(false);
      setRevertingCampaign(null);
      refreshAllData();
      setCampaignSubTab('active');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setRevertingCampaignId(null);
      setRevertingMode(null);
    }
  };

  const handleRequestRevertToDraft = campaign => {
    if (!campaign || revertingCampaignId || revertingMode) return;
    if (campaign.analysis_ran_at) {
      executeRevertToDraft(campaign, true);
      return;
    }
    setRevertingCampaign(campaign);
    setShowRevertModal(true);
  };

  const handleConfirmRevertToDraft = (clearHistoricalData = true) => {
    executeRevertToDraft(revertingCampaign, clearHistoricalData);
  };

  // Unified Campaign Access & Ownership Controls (Admin Only)
  const openPermModal = c => {
    setPermCampaign(c);
    setAccessOwnerId(c.created_by ? String(c.created_by) : '');
    setAccessReason('');
    const currentAllowed = Array.isArray(c.allowed_editors) ? c.allowed_editors.map(Number) : [];
    setPermManagerIds(currentAllowed);
    setShowPermModal(true);
  };

  const handleTogglePermManager = managerId => {
    const numericId = Number(managerId);
    setPermManagerIds(prev =>
      prev.includes(numericId) ? prev.filter(id => id !== numericId) : [...prev, numericId]
    );
  };

  const handleSaveCampaignPermissions = async e => {
    e.preventDefault();
    if (!permCampaign) return;
    setSavingPerms(true);
    try {
      const targetOwnerId = accessOwnerId ? parseInt(accessOwnerId, 10) : permCampaign.created_by;
      const ownerChanged =
        (permCampaign.status === 'OPEN' || permCampaign.status === 'DRAFT') &&
        targetOwnerId &&
        targetOwnerId !== permCampaign.created_by;

      if (ownerChanged) {
        await api.patch(`/campaigns/${permCampaign.id}/reassign`, {
          newManagerId: targetOwnerId,
          reason: accessReason.trim(),
        });
      }

      const cleanPeerIds = permManagerIds.filter(id => id !== targetOwnerId);
      await api.put(`/campaigns/${permCampaign.id}/edit-permissions`, {
        managerIds: cleanPeerIds,
      });

      showToast(
        ownerChanged
          ? 'Campaign ownership reassigned and peer edit access updated.'
          : `Campaign edit access updated (${cleanPeerIds.length} peer editor${cleanPeerIds.length === 1 ? '' : 's'}).`
      );
      setShowPermModal(false);
      setPermCampaign(null);
      refreshAllData(true);
    } catch (err) {
      showToast(err.message || 'Failed to update campaign access & ownership.', 'error');
    } finally {
      setSavingPerms(false);
    }
  };

  // Permanent Delete Campaign from Database (Administrator Privilege)
  const handleConfirmPermanentDelete = async () => {
    if (!permanentDeleteCampaign) return;
    setPermanentDeleteLoading(true);
    try {
      const res = await api.delete(`/campaigns/${permanentDeleteCampaign.id}/permanent`);
      showToast(res.message || 'Campaign permanently deleted from database.', 'success');
      setShowPermanentDeleteModal(false);
      setPermanentDeleteCampaign(null);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setPermanentDeleteLoading(false);
    }
  };

  const openResponsesView = async (campId, page = 1, limit = responsesPageSize) => {
    setLoadingResponses(true);
    setShowResponsesModal(true);
    setResponsesPage(page);
    setResponsesViewMode('by_question');
    setResponsesFilterQ('all');
    setResponsesSearchText('');
    try {
      const res = await api.get(`/campaigns/${campId}/responses?page=${page}&limit=${limit}`);
      setResponsesData(res);
      setLoadingResponses(false);
    } catch (err) {
      setLoadingResponses(false);
      showToast(err.message, 'error');
    }
  };

  const handleConfirmDeleteSingleResponse = async () => {
    if (!deletingResponse || !responsesData?.campaign?.id) return;
    setDeletingResponseLoading(true);
    try {
      await api.delete(`/campaigns/${responsesData.campaign.id}/responses/${deletingResponse.id}`);
      showToast('Response deleted successfully.', 'success');
      setDeletingResponse(null);
      await openResponsesView(responsesData.campaign.id, responsesPage, responsesPageSize);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setDeletingResponseLoading(false);
    }
  };

  const handleConfirmDeleteAllResponses = async () => {
    if (!responsesData?.campaign?.id) return;
    setDeleteAllResponsesLoading(true);
    try {
      await api.delete(`/campaigns/${responsesData.campaign.id}/responses`);
      showToast('All responses for this campaign have been deleted.', 'success');
      setShowDeleteAllResponsesModal(false);
      await openResponsesView(responsesData.campaign.id, 1, responsesPageSize);
      refreshAllData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setDeleteAllResponsesLoading(false);
    }
  };

  const handleCommitLocalDraftToDb = async () => {
    if (!localDraftInfo?.rawPayload) return;
    const p = localDraftInfo.rawPayload;
    setSavingCampaign(true);
    try {
      await api.post('/campaigns', {
        title: (p.title || '').trim() || 'Untitled Consultation Campaign',
        description: p.description || '',
        objectives: p.objectives || '',
        additionalInstructions: p.additionalInstructions || '',
        openingDate: p.openingDate || undefined,
        closingDate: p.closingDate || undefined,
        questions: Array.isArray(p.questions) ? p.questions : [],
        stakeholderIds: Array.isArray(p.selectedStakeholderIds) ? p.selectedStakeholderIds : [],
        participantDeliveryModes: p.participantDeliveryModes || {},
        status: 'DRAFT',
        publishNow: false,
        reviewCompleted: Boolean(p.reachedReview || p.currentStep === 4),
      });
      try {
        localStorage.removeItem('potentpolicy_wizard_draft_new');
      } catch {}
      setLocalDraftInfo(null);
      showToast('Draft saved to Consultations & Drafts.');
      refreshAllData(true);
    } catch (err) {
      showToast(err.message || 'Failed to save draft.', 'error');
    } finally {
      setSavingCampaign(false);
    }
  };

  const safeNavigate = (targetView, action = null) => {
    if (action !== 'logout' && targetView === activeView) {
      return;
    }
    if (activeView === 'create_campaign') {
      let hasDraft = false;
      try {
        const editKey = editingCampaign?.id ? `potentpolicy_wizard_draft_edit_${editingCampaign.id}` : null;
        hasDraft = Boolean(
          wizardApiRef.current?.hasUnsavedChanges() ||
          editingCampaign ||
          localStorage.getItem('potentpolicy_wizard_draft_new') ||
          (editKey && localStorage.getItem(editKey)) ||
          localStorage.getItem('potentpolicy_campaign_wizard_draft_v1')
        );
      } catch (e) {
        hasDraft = Boolean(wizardApiRef.current?.hasUnsavedChanges() || editingCampaign);
      }
      if (hasDraft) {
        setPendingNav(action ? { action } : { view: targetView });
        setShowNavWarningModal(true);
        return;
      }
    }
    if (activeView === 'personal_profile' && isEditingPersonalRef.current) {
      if (hasUnsavedPersonalChanges()) {
        setProfileNavWarning({ type: 'personal', view: targetView, action });
        return;
      }
      resetPersonalEditState();
    }
    if (activeView === 'profile' && isEditingOrgRef.current) {
      if (hasUnsavedOrgChanges()) {
        setProfileNavWarning({ type: 'org', view: targetView, action });
        return;
      }
      resetOrgEditState();
    }
    if (action === 'logout') {
      logout();
      return;
    }
    setFilterByManagerId(null);
    setEditingCampaign(null);
    setActiveView(targetView);
  };

  const openChangePasswordModal = () => {
    setChangePwdForm({ newPassword: '', confirmPassword: '' });
    setShowChangeNewPwd(false);
    setShowChangeConfirmPwd(false);
    setChangePwdError('');
    setChangePwdSuccess('');
    setShowChangePwdModal(true);
  };

  const handleSubmitChangePassword = async e => {
    e.preventDefault();
    setChangePwdError('');
    if (!changePwdForm.newPassword || changePwdForm.newPassword.length < 8) {
      setChangePwdError('New password must be at least 8 characters long.');
      return;
    }
    if (
      !/[A-Z]/.test(changePwdForm.newPassword) ||
      !/\d/.test(changePwdForm.newPassword) ||
      !/[!@#$%^&*]/.test(changePwdForm.newPassword)
    ) {
      setChangePwdError(
        'Password must contain at least 1 uppercase letter, 1 number, and 1 special character (!@#$%^&*).'
      );
      return;
    }
    if (changePwdForm.newPassword !== changePwdForm.confirmPassword) {
      setChangePwdError('Passwords do not match.');
      return;
    }
    setChangingPwd(true);
    try {
      const res = await api.post('/auth/change-password', {
        newPassword: changePwdForm.newPassword,
        confirmPassword: changePwdForm.confirmPassword,
      });
      setChangePwdSuccess(res.message || 'Password updated successfully.');
      showToast(res.message || 'Password updated successfully.');
    } catch (err) {
      setChangePwdError(err.message || 'Failed to update password.');
    } finally {
      setChangingPwd(false);
    }
  };

  const openDeleteAccountModal = async () => {
    setDeleteAccountMode(null);
    setTransferManagerId('');
    setNewAdminForm({
      firstName: '',
      lastName: '',
      email: '',
      phone: '',
      department: configuredDepartments[0] || '',
      designation: '',
    });
    setPendingAdminTransfer(null);
    setDeleteAccountError('');
    setTransferSuccessState(null);
    setLogoutCountdown(null);
    setShowDeleteAccountModal(true);

    if (isAdmin) {
      try {
        const res = await api.get('/auth/admin/pending-transfer');
        if (res?.pendingTransfer) {
          setPendingAdminTransfer(res.pendingTransfer);
          setDeleteAccountMode('pending_verification');
        }
      } catch {
        // Non-blocking check
      }
    }
  };

  const handleCancelPendingTransfer = async () => {
    setDeleteAccountError('');
    setDeleteAccountLoading(true);
    try {
      const res = await api.delete('/auth/admin/pending-transfer');
      setPendingAdminTransfer(null);
      setDeleteAccountMode(null);
      showToast(res.message || 'Pending transfer cancelled.');
    } catch (err) {
      setDeleteAccountError(err.message || 'Failed to cancel pending transfer.');
    } finally {
      setDeleteAccountLoading(false);
    }
  };

  const closeDeleteAccountModal = () => {
    if (deleteAccountLoading || logoutCountdown !== null) return;
    setShowDeleteAccountModal(false);
  };

  const handleDeleteManagerAccount = async () => {
    setDeleteAccountError('');
    setDeleteAccountLoading(true);
    try {
      const res = await api.delete('/auth/account/manager');
      suppressFocusRefreshRef.current = true;
      setShowDeleteAccountModal(false);
      showToast(res.message || 'Account deleted successfully.');
      logout();
    } catch (err) {
      setDeleteAccountError(err.message || 'Failed to delete account.');
    } finally {
      setDeleteAccountLoading(false);
    }
  };

  const handleTransferToManager = async e => {
    e.preventDefault();
    if (!transferManagerId) {
      setDeleteAccountError('Select an active Campaign Manager.');
      return;
    }
    setDeleteAccountError('');
    setDeleteAccountLoading(true);
    try {
      const res = await api.post('/auth/admin/transfer-and-delete', {
        targetManagerId: Number(transferManagerId),
      });
      suppressFocusRefreshRef.current = true;
      if (res.activityLog) {
        setActivities(prev => [res.activityLog, ...prev]);
      }
      setTransferSuccessState({
        message: res.message || 'Admin changed successfully.',
        newAdmin: res.newAdmin || null,
      });
      setLogoutCountdown(5);
      showToast(res.message || 'Admin changed successfully.');
    } catch (err) {
      setDeleteAccountError(err.message || 'Failed to transfer ownership.');
    } finally {
      setDeleteAccountLoading(false);
    }
  };

  const handleCreateAndTransferAdmin = async e => {
    e.preventDefault();
    setDeleteAccountError('');
    if (
      !newAdminForm.firstName.trim() ||
      !newAdminForm.lastName.trim() ||
      !newAdminForm.email.trim() ||
      !newAdminForm.department.trim()
    ) {
      setDeleteAccountError('Please fill in First Name, Last Name, Official Email, and Department.');
      return;
    }
    const cleanEmail = newAdminForm.email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setDeleteAccountError('Enter a valid official email address.');
      return;
    }
    const domainChk = validateOrgEmailDomain(
      cleanEmail,
      orgProfile?.domain || user?.domain,
      orgProfile?.name || user?.orgName,
      'Admin'
    );
    if (!domainChk.valid) {
      setDeleteAccountError(domainChk.error);
      return;
    }
    const cleanPhone = (newAdminForm.phone || '').trim();
    if (cleanPhone && !/^\d{10}$/.test(cleanPhone)) {
      setDeleteAccountError('Contact phone must be a valid 10-digit number.');
      return;
    }
    const deptEval = evaluateManualDepartment({
      department: newAdminForm.department.trim(),
      org: orgProfile || user,
    });
    if (!deptEval.valid) {
      setDeleteAccountError(deptEval.error);
      return;
    }
    setDeleteAccountLoading(true);
    try {
      const res = await api.post('/auth/admin/create-and-transfer', {
        ...newAdminForm,
        email: cleanEmail,
        phone: cleanPhone,
        department: deptEval.canonicalDepartment || newAdminForm.department.trim(),
      });
      if (res.activityLog) {
        setActivities(prev => [res.activityLog, ...prev]);
      }
      if (res.pending && res.pendingTransfer) {
        setPendingAdminTransfer(res.pendingTransfer);
        setDeleteAccountMode('pending_verification');
        showToast(res.message || 'Verification link sent. Your account stays active until verified.');
      } else {
        suppressFocusRefreshRef.current = true;
        setTransferSuccessState({
          message: res.message || 'Admin changed successfully.',
          newAdmin: res.newAdmin || null,
        });
        setLogoutCountdown(5);
        showToast(res.message || 'Admin changed successfully.');
      }
    } catch (err) {
      setDeleteAccountError(err.message || 'Failed to transfer ownership.');
    } finally {
      setDeleteAccountLoading(false);
    }
  };

  const handleDeleteOrgAndAdmin = async () => {
    setDeleteAccountError('');
    setDeleteAccountLoading(true);
    try {
      const res = await api.delete('/auth/admin/delete-organisation');
      suppressFocusRefreshRef.current = true;
      setShowDeleteAccountModal(false);
      showToast(res.message || 'Organisation and account deleted.');
      logout();
    } catch (err) {
      setDeleteAccountError(err.message || 'Failed to delete organisation.');
    } finally {
      setDeleteAccountLoading(false);
    }
  };

  const handleSaveProfile = async e => {
    e.preventDefault();
    const cleanPhone = (profileForm.phone || '').trim();
    if (cleanPhone && !/^\d{10}$/.test(cleanPhone)) {
      showToast('Contact phone must be a valid 10-digit number.', 'error');
      return;
    }
    const deptEval = evaluateManualDepartment({
      department: profileForm.department?.trim() || '',
      org: orgProfile || user,
    });
    if (!deptEval.valid) {
      showToast(deptEval.error, 'error');
      return;
    }
    const resolvedDept = deptEval.canonicalDepartment || profileForm.department;
    const currentEmail = (user?.email || '').toLowerCase().trim();
    const targetEmail = (profileForm.email || currentEmail).toLowerCase().trim();

    if (isAdmin && targetEmail !== currentEmail) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
        showToast('Please enter a valid new official email address.', 'error');
        return;
      }
      setSavingProfile(true);
      try {
        const res = await api.post('/auth/profile/request-email-otp', { newEmail: targetEmail });
        setPendingNewEmail(targetEmail);
        setEmailOtpCode('');
        setEmailOtpError('');
        setEmailOtpCooldown(60);
        setShowEmailOtpModal(true);
        showToast(res.message || `OTP sent to ${targetEmail}`);
      } catch (err) {
        showToast(err.message || 'Failed to send verification OTP.', 'error');
      } finally {
        setSavingProfile(false);
      }
      return;
    }

    setSavingProfile(true);
    try {
      const payload = {
        ...profileForm,
        phone: cleanPhone,
        department: resolvedDept,
      };
      const res = await api.put('/auth/profile', payload);
      updateUser({
        firstName: profileForm.firstName,
        lastName: profileForm.lastName,
        department: res.department || resolvedDept,
        designation: profileForm.designation,
        phone: cleanPhone,
      });
      isEditingPersonalRef.current = false;
      setIsEditingPersonal(false);
      showToast(res.message);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setSavingProfile(false);
    }
  };

  const handleVerifyEmailChangeOtp = async e => {
    e.preventDefault();
    if (!emailOtpCode.trim() || emailOtpCode.trim().length !== 6) {
      setEmailOtpError('Please enter the 6-digit OTP sent to your new email address.');
      return;
    }
    setVerifyingEmailOtp(true);
    setEmailOtpError('');
    try {
      const res = await api.post('/auth/profile/verify-email-change', {
        newEmail: pendingNewEmail,
        otp: emailOtpCode.trim(),
        firstName: profileForm.firstName,
        lastName: profileForm.lastName,
        department: profileForm.department,
        designation: profileForm.designation,
        phone: profileForm.phone,
      });
      if (res.token && res.user) {
        login(res.token, res.user);
      }
      if (res.organisation) {
        setOrgProfile(prev => (prev ? { ...prev, ...res.organisation } : res.organisation));
        if (!isEditingOrgRef.current) {
          setOrgForm(prev => ({
            ...prev,
            domain: res.organisation.domain ?? prev.domain,
            contactEmail: res.organisation.contactEmail ?? prev.contactEmail,
          }));
        }
      }
      fetchOrgProfile();
      setShowEmailOtpModal(false);
      isEditingPersonalRef.current = false;
      setIsEditingPersonal(false);
      setPendingNewEmail('');
      setEmailOtpCode('');
      showToast(
        res.domainChanged && res.organisation?.domain
          ? `Official email verified! Organisation domain updated to ${res.organisation.domain}.`
          : (res.message || 'Email verified and profile updated!')
      );
    } catch (err) {
      setEmailOtpError(err.message || 'Invalid or expired OTP.');
    } finally {
      setVerifyingEmailOtp(false);
    }
  };

  const handleResendEmailChangeOtp = async () => {
    if (emailOtpCooldown > 0 || !pendingNewEmail) return;
    setEmailOtpError('');
    try {
      const res = await api.post('/auth/profile/request-email-otp', { newEmail: pendingNewEmail });
      setEmailOtpCooldown(60);
      showToast(res.message || `New OTP sent to ${pendingNewEmail}`);
    } catch (err) {
      setEmailOtpError(err.message || 'Failed to resend OTP.');
    }
  };

  const handleOrgLogoUpload = e => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      showToast('Logo file size must be under 2 MB.', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = evt => {
      setOrgForm(p => ({ ...p, logoUrl: String(evt.target?.result || '') }));
    };
    reader.readAsDataURL(file);
  };

  const appendCustomOrgDepartments = (rawInput, existingList, deptTotal) => {
    const candidates = String(rawInput || '')
      .split(',')
      .map(s => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (candidates.length === 0) return { nextList: existingList, addedCount: 0, error: null };

    const seen = new Set(existingList.map(d => d.toLowerCase()));
    const nextList = [...existingList];
    let addedCount = 0;

    for (const item of candidates) {
      const key = item.toLowerCase();
      if (seen.has(key)) continue;
      if (deptTotal > 0 && nextList.length >= deptTotal) {
        return {
          nextList,
          addedCount,
          error: `Departments (${nextList.length}) cannot exceed Number of Departments (${deptTotal}).`,
        };
      }
      seen.add(key);
      nextList.push(item);
      addedCount++;
    }
    return { nextList, addedCount, error: null };
  };

  const handleSaveOrgProfile = async e => {
    e.preventDefault();
    const cleanPostal = (orgForm.postalCode || '').trim();
    if (cleanPostal && !/^\d{4,10}$/.test(cleanPostal)) {
      showToast('Postal / ZIP Code must contain only numbers (4–10 digits).', 'error');
      return;
    }
    const cleanOrgPhone = (orgForm.contactNumber || '').trim();
    if (cleanOrgPhone && !/^\d{10}$/.test(cleanOrgPhone)) {
      showToast('Official contact number must be a valid 10-digit number.', 'error');
      return;
    }
    const deptTotal = parseInt(orgForm.departmentCount, 10) || 0;
    let effectiveDepartments = Array.isArray(orgForm.primaryDepartments) ? [...orgForm.primaryDepartments] : [];
    if (customOrgDept.trim()) {
      const merged = appendCustomOrgDepartments(customOrgDept, effectiveDepartments, deptTotal);
      if (merged.error) {
        showToast(merged.error, 'error');
        return;
      }
      effectiveDepartments = merged.nextList;
    }

    const primaryCount = effectiveDepartments.length;
    if (deptTotal < 1) {
      showToast('Number of Departments must be at least 1.', 'error');
      return;
    }
    if (primaryCount < 1) {
      showToast('Please configure at least one department.', 'error');
      return;
    }
    if (primaryCount > deptTotal) {
      showToast(
        `Departments (${primaryCount}) cannot exceed Number of Departments (${deptTotal}). Remove ${primaryCount - deptTotal} department(s) or increase Number of Departments.`,
        'error'
      );
      return;
    }

    setSavingOrgProfile(true);
    try {
      const res = await api.put('/organisation/profile', {
        ...orgForm,
        primaryDepartments: effectiveDepartments,
        primaryDepartmentCount: effectiveDepartments.length,
        logo: orgForm.logoUrl,
      });
      setCustomOrgDept('');
      const o = res.organisation;
      setOrgProfile(o);
      setOrgForm(buildOrgFormFromProfile(o));
      updateUser({
        orgName: o.name,
        displayName: o.displayName,
        orgType: o.orgType,
        industry: o.industry,
        website: o.website,
        logoUrl: o.logoUrl,
        description: o.description,
        yearEstablished: o.yearEstablished,
        domain: o.domain,
        country: o.country,
        state: o.state,
        city: o.city,
        size: o.size,
        employeeCount: o.employeeCount,
        departmentCount: o.departmentCount,
        primaryDepartmentCount: o.primaryDepartmentCount,
        primaryDepartments: o.primaryDepartments,
        branchCount: o.branchCount,
        organisationStructure: o.organisationStructure,
      });
      isEditingOrgRef.current = false;
      setIsEditingOrg(false);
      showToast(res.message || 'Organisation profile updated successfully.');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      setSavingOrgProfile(false);
    }
  };

  const handleOpenGetAnalysis = campaignId => {
    setSelectedAnalysisCampaignId(campaignId);
    setAnalysisTrigger({ campaignId: Number(campaignId), nonce: Date.now() });
    setActiveView('analysis');
  };

  // Quick-Cohort Selection Helpers (used in both Create Campaign & Participant Picker)
  const applyCohortSelection = (targetListSetter, currentIds, predicate) => {
    const matchingIds = activeStakeholders.filter(predicate).map(s => s.id);
    const merged = [...new Set([...currentIds, ...matchingIds])];
    targetListSetter(merged);
  };

  // ── Navigation Menu Definitions ──
  const adminMenuItems = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'managers', label: 'Campaign Managers', icon: UserCheck, badge: stats.totalCampaignManagers },
    { id: 'stakeholders', label: 'Stakeholder Directory', icon: Users, badge: stats.totalStakeholders },
    { id: 'all_campaigns', label: 'All Campaigns', icon: FolderKanban, badge: stats.totalCampaigns },
    { id: 'profile', label: 'Organisation Profile', icon: Building2 },
    { id: 'personal_profile', label: 'Personal Profile', icon: User },
  ];

  const managerMenuItems = [
    { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { id: 'my_campaigns', label: 'My Campaigns', icon: FolderKanban, badge: campaigns.filter(c => c.created_by === user?.id).length },
    { id: 'analysis', label: 'Analysis', icon: BarChart3 },
    { id: 'personal_profile', label: 'Profile', icon: User },
  ];

  const activeMenuItems = portalMode === 'ADMIN' ? adminMenuItems : managerMenuItems;

  return (
    <div className="dash-layout">
      {/* ══════════════════════════════════════════════════════════════
          COLLAPSIBLE LEFT SIDEBAR NAVIGATION
         ══════════════════════════════════════════════════════════════ */}
      <aside className={`dash-sidebar ${sidebarCollapsed ? 'dash-sidebar--collapsed' : ''}`}>
        <div className="dash-sidebar__top">
          {!sidebarCollapsed && (
            <Link to="/" className="dash-sidebar__brand">
              <svg width="24" height="24" viewBox="0 0 32 32" fill="none">
                <rect width="32" height="32" rx="7" fill="var(--brand-accent)" />
                <path d="M8 10h10a6 6 0 0 1 0 12H8V10z" fill="white" opacity="0.9" />
                <rect x="8" y="14" width="7" height="4" rx="1" fill="var(--brand-accent)" />
              </svg>
              <span>PotentPolicy</span>
            </Link>
          )}
          <button
            className="dash-sidebar__collapse-btn"
            onClick={() => setSidebarCollapsed(c => !c)}
            title={sidebarCollapsed ? 'Expand Sidebar' : 'Collapse Sidebar'}
          >
            {sidebarCollapsed ? <ChevronRight size={15} /> : <ChevronLeft size={15} />}
          </button>
        </div>

        <nav className="dash-sidebar__nav">
          {!sidebarCollapsed && (
            <div className="dash-sidebar__section-label">
              {portalMode === 'ADMIN' ? 'Administrator Menu' : 'Campaign Manager Menu'}
            </div>
          )}

          {activeMenuItems.map(item => {
            const IconComp = item.icon;
            const isActive = activeView === item.id || (item.id === 'my_campaigns' && activeView === 'create_campaign');
            return (
              <button
                key={item.id}
                type="button"
                className={`dash-nav-item ${isActive ? 'active' : ''}`}
                onClick={() => safeNavigate(item.id)}
                title={sidebarCollapsed ? item.label : undefined}
              >
                <IconComp size={18} style={{ flexShrink: 0 }} />
                {!sidebarCollapsed && (
                  <>
                    <span>{item.label}</span>
                    {typeof item.badge === 'number' && (
                      <span className="dash-nav-item__badge">{item.badge}</span>
                    )}
                  </>
                )}
              </button>
            );
          })}
        </nav>

        <div className="dash-sidebar__footer">
          <button
            type="button"
            className="dash-nav-item dash-nav-item--logout"
            onClick={() => safeNavigate(null, 'logout')}
            title="Logout"
          >
            <LogOut size={18} style={{ flexShrink: 0 }} />
            {!sidebarCollapsed && <span>Logout</span>}
          </button>
        </div>
      </aside>

      {/* ══════════════════════════════════════════════════════════════
          MAIN WORKSPACE AREA
         ══════════════════════════════════════════════════════════════ */}
      <div className="dash-main-wrap">
        {/* ── Top Header ── */}
        <header className="dash-header">
          <div className="dash-header__left">
            <div className="dash-header__org-pill">
              <Building2 size={14} color="var(--brand-accent)" />
              <span>{user?.orgName || 'Institutional Workspace'}</span>
            </div>

            {isAdmin && user?.orgCode && (
              <div
                className="dash-header__org-code"
                onClick={handleCopyOrgCode}
                title="Click to copy confidential Organisation Code"
              >
                <span>Org Code: {user.orgCode}</span>
                {copiedCode ? <Check size={12} color="var(--sentiment-positive)" /> : <Copy size={12} />}
              </div>
            )}
          </div>

          <div className="dash-header__right">
            <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
              {user?.roles?.map(r => (
                <span
                  key={r}
                  className={`dash-role-badge ${
                    r === 'ADMIN' ? 'dash-role-badge--admin' : 'dash-role-badge--manager'
                  }`}
                >
                  {r.replace('_', ' ')}
                </span>
              ))}
            </div>

            <button
              type="button"
              onClick={toggleTheme}
              className="dash-btn-secondary dash-btn-sm"
              title="Toggle Light / Dark theme"
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            </button>

            <button
              type="button"
              onClick={() => safeNavigate('personal_profile')}
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--text-primary)',
                fontSize: '0.86rem',
                fontWeight: '600',
                cursor: 'pointer',
              }}
            >
              {user?.firstName} {user?.lastName}
            </button>
          </div>
        </header>

        {/* ── Toast Notification Banner ── */}
        {uiMessage.text && (
          <div
            style={{
              position: 'fixed',
              bottom: '1.5rem',
              right: '1.5rem',
              background: uiMessage.type === 'error' ? 'var(--sentiment-negative)' : '#23272A',
              color: '#ffffff',
              padding: '0.85rem 1.25rem',
              borderRadius: '10px',
              boxShadow: 'var(--shadow-lg)',
              zIndex: 1000,
              display: 'flex',
              alignItems: 'center',
              gap: '0.55rem',
              fontSize: '0.86rem',
              fontWeight: '600',
              borderLeft: `4px solid ${
                uiMessage.type === 'error' ? '#fff' : 'var(--brand-accent)'
              }`,
            }}
          >
            {uiMessage.type === 'error' ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
            <span>{uiMessage.text}</span>
          </div>
        )}

        {/* ── Main Content Body ── */}
        <main className="dash-body">
          {/* ══════════════════════════════════════════════════════════
              VIEW 1A: ADMINISTRATOR DASHBOARD
             ══════════════════════════════════════════════════════════ */}
          {portalMode === 'ADMIN' && activeView === 'dashboard' && (
            <div className="animate-fade-in">
              <div className="dash-action-bar">
                <div>
                  <h2 className="dash-title">Administrator Governance Dashboard</h2>
                  <p className="dash-subtitle">
                    Centralised oversight of Campaign Managers, the Stakeholder Directory, and institutional consultations.
                  </p>
                </div>
              </div>

              {/* Company / Institutional Summary & Logo Card */}
              <div className="dash-company-card">
                <div className="dash-company-card__left">
                  <div className="dash-company-logo">
                    {orgProfile?.logoUrl || user?.logoUrl ? (
                      <img
                        src={orgProfile?.logoUrl || user?.logoUrl}
                        alt={orgProfile?.name || user?.orgName || 'Organisation Logo'}
                        style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                      />
                    ) : (
                      getOrgMonogram(orgProfile?.name || user?.orgName)
                    )}
                  </div>
                  <div className="dash-company-info">
                    <h3 className="dash-company-info__name">
                      {orgProfile?.name || user?.orgName || 'Institutional Workspace'}
                      {(orgProfile?.displayName || user?.displayName) && (
                        <span style={{ fontWeight: '500', fontSize: '0.88rem', color: 'var(--text-secondary)' }}>
                          ({orgProfile?.displayName || user?.displayName})
                        </span>
                      )}
                    </h3>
                    {(() => {
                      const rawDesc = orgProfile?.description || user?.description || '';
                      if (!rawDesc) return null;
                      const shortDesc = rawDesc.length > 175 ? `${rawDesc.slice(0, 175).trim()}…` : rawDesc;
                      return <p className="dash-company-info__desc">{shortDesc}</p>;
                    })()}
                    <div className="dash-company-meta-pills">
                      {(orgProfile?.orgType || user?.orgType) && (
                        <span className="dash-company-meta-pill">
                          <Building2 size={13} color="var(--brand-accent)" /> Type: {orgProfile?.orgType || user?.orgType}
                        </span>
                      )}
                      {(orgProfile?.industry || user?.industry) && (
                        <span className="dash-company-meta-pill">
                          Industry: {orgProfile?.industry || user?.industry}
                        </span>
                      )}
                      {(orgProfile?.size || user?.size) && (
                        <span className="dash-company-meta-pill">
                          Size: {orgProfile?.size || user?.size}
                        </span>
                      )}
                      {(orgProfile?.city || user?.city || orgProfile?.country || user?.country) && (
                        <span className="dash-company-meta-pill">
                          Location:{' '}
                          {[
                            orgProfile?.city || user?.city,
                            orgProfile?.state || user?.state,
                            orgProfile?.country || user?.country,
                          ]
                            .filter(Boolean)
                            .join(', ')}
                        </span>
                      )}
                      {(orgProfile?.createdAt || user?.orgCreatedAt) && (
                        <span className="dash-company-meta-pill">
                          Registered: {new Date(orgProfile?.createdAt || user?.orgCreatedAt).toLocaleDateString()}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* 6 Summary Metric Cards */}
              <div className="dash-stats-grid">
                <div className="dash-stat-card">
                  <div className="dash-stat-card__top">
                    <span className="dash-stat-card__label">Total Campaign Managers</span>
                    <div className="dash-stat-card__icon">
                      <UserCheck size={17} />
                    </div>
                  </div>
                  <div className="dash-stat-card__value">{stats.totalCampaignManagers}</div>
                  <div className="dash-stat-card__meta">Authorised consultation leads</div>
                </div>

                <div className="dash-stat-card">
                  <div className="dash-stat-card__top">
                    <span className="dash-stat-card__label">Total Stakeholders</span>
                    <div className="dash-stat-card__icon">
                      <Users size={17} />
                    </div>
                  </div>
                  <div className="dash-stat-card__value">{stats.totalStakeholders}</div>
                  <div className="dash-stat-card__meta">
                    {stats.activeStakeholders} active in central directory
                  </div>
                </div>

                <div className="dash-stat-card">
                  <div className="dash-stat-card__top">
                    <span className="dash-stat-card__label">Total Campaigns</span>
                    <div className="dash-stat-card__icon">
                      <FolderKanban size={17} />
                    </div>
                  </div>
                  <div className="dash-stat-card__value">{stats.totalCampaigns}</div>
                  <div className="dash-stat-card__meta">{stats.draftCampaigns} in draft preparation</div>
                </div>

                <div className="dash-stat-card">
                  <div className="dash-stat-card__top">
                    <span className="dash-stat-card__label">Active Campaigns</span>
                    <div className="dash-stat-card__icon">
                      <Activity size={17} />
                    </div>
                  </div>
                  <div className="dash-stat-card__value">{stats.activeCampaigns}</div>
                  <div className="dash-stat-card__meta">Currently collecting feedback</div>
                </div>

                <div className="dash-stat-card">
                  <div className="dash-stat-card__top">
                    <span className="dash-stat-card__label">Completed Campaigns</span>
                    <div className="dash-stat-card__icon">
                      <CheckCircle2 size={17} />
                    </div>
                  </div>
                  <div className="dash-stat-card__value">{stats.completedCampaigns}</div>
                  <div className="dash-stat-card__meta">Closed &amp; ready for deliberation</div>
                </div>

                <div className="dash-stat-card">
                  <div className="dash-stat-card__top">
                    <span className="dash-stat-card__label">Total Feedback Submissions</span>
                    <div className="dash-stat-card__icon">
                      <FileText size={17} />
                    </div>
                  </div>
                  <div className="dash-stat-card__value">{stats.totalFeedbackSubmissions}</div>
                  <div className="dash-stat-card__meta">Verified stakeholder responses</div>
                </div>
              </div>

              {/* Recent Institutional Activity Feed (Only Recent Activity on Dashboard) */}
              <div className="dash-panel">
                <div className="dash-panel__title">
                  <span>Recent Institutional Activity</span>
                  <button
                    type="button"
                    className="dash-btn-secondary dash-btn-sm"
                    onClick={fetchStatsAndActivity}
                    title="Refresh Activity"
                  >
                    <RefreshCw size={13} />
                  </button>
                </div>

                {activities.length === 0 ? (
                  <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                    No recent administrative or campaign events logged yet.
                  </div>
                ) : (
                  <div className="dash-activity-list">
                    {activities.slice(0, 8).map(act => (
                      <div key={act.id} className="dash-activity-item">
                        <span className="dash-activity-dot" />
                        <div style={{ flex: 1 }}>
                          <div className="dash-activity-text">{act.description}</div>
                          <div className="dash-activity-meta">
                            {act.actorName ? `By ${act.actorName} · ` : ''}
                            {new Date(act.createdAt).toLocaleString()}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ══════════════════════════════════════════════════════════
              VIEW 1B: CAMPAIGN MANAGER DASHBOARD (INFORMATIONAL OVERVIEW)
             ══════════════════════════════════════════════════════════ */}
          {portalMode === 'MANAGER' && activeView === 'dashboard' && (() => {
            const activeList = campaigns.filter(c => c.status === 'OPEN');
            const totalInvited = campaigns.reduce((acc, c) => acc + (Number(c.participant_count) || 0), 0);
            const totalFeedbackCount = stats.myFeedbackSubmissions || 0;
            const overallRate = totalInvited > 0 ? Math.min(100, Math.round((totalFeedbackCount / totalInvited) * 100)) : 0;
            const totalSentiment = (managerSentiment.positive || 0) + (managerSentiment.neutral || 0) + (managerSentiment.negative || 0);
            const hasSentimentData = totalSentiment > 0;
            const posPct = hasSentimentData ? Math.round((managerSentiment.positive / totalSentiment) * 100) : 0;
            const neuPct = hasSentimentData ? Math.round((managerSentiment.neutral / totalSentiment) * 100) : 0;
            const negPct = hasSentimentData ? Math.max(0, 100 - posPct - neuPct) : 0;

            return (
              <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
                {/* ── Top Header Banner (Informational Only - No Action Buttons) ── */}
                <div className="cm-hero-banner" style={{ margin: 0 }}>
                  <div className="cm-hero-left">
                    <div className="cm-hero-avatar">
                      {user?.firstName?.[0] || 'M'}
                    </div>
                    <div>
                      <h2 className="cm-hero-meta-title">
                        Welcome back, {user?.firstName ? `${user.firstName} ${user.lastName || ''}`.trim() : 'Campaign Manager'} 👋
                      </h2>
                      <div className="cm-hero-tags">
                        <span className="cm-badge-accent">
                          <ShieldCheck size={12} style={{ display: 'inline', marginRight: '4px', verticalAlign: '-1px' }} />
                          {user?.designation || 'Campaign Manager'}
                        </span>
                        <span className="cm-badge-subtle">
                          <Building2 size={12} style={{ display: 'inline', marginRight: '4px', verticalAlign: '-1px' }} />
                          {user?.department || 'Policy Operations'}
                        </span>
                        <span className="cm-badge-subtle" style={{ color: 'var(--sentiment-positive)', fontWeight: 600 }}>
                          <span className="cm-pulse-dot" style={{ marginRight: '5px' }} />
                          Consultation Ops Online
                        </span>
                        <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                          &bull; {new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* ── Top Executive KPI Cards (4 High-Impact Metrics) ── */}
                <div className="cm-kpi-grid" style={{ margin: 0 }}>
                  <div className="cm-kpi-card" style={{ borderTop: '3px solid var(--sentiment-positive)' }}>
                    <div className="cm-kpi-card__top">
                      <span className="cm-kpi-card__label">Active Consultations</span>
                      <div className="cm-kpi-card__icon" style={{ background: 'var(--sentiment-positive-bg)', color: 'var(--sentiment-positive)' }}>
                        <Activity size={18} />
                      </div>
                    </div>
                    <div className="cm-kpi-card__value">{stats.myActiveCampaigns}</div>
                    <div className="cm-kpi-card__meta">
                      <span className="cm-pulse-dot" />
                      <span>{stats.myActiveCampaigns === 1 ? '1 consultation currently open' : `${stats.myActiveCampaigns} consultations currently live`}</span>
                    </div>
                  </div>

                  <div className="cm-kpi-card" style={{ borderTop: '3px solid var(--brand-accent)' }}>
                    <div className="cm-kpi-card__top">
                      <span className="cm-kpi-card__label">Stakeholder Engagement</span>
                      <div className="cm-kpi-card__icon" style={{ background: 'rgba(194, 65, 12, 0.12)', color: 'var(--brand-accent)' }}>
                        <TrendingUp size={18} />
                      </div>
                    </div>
                    <div className="cm-kpi-card__value">
                      {overallRate}%
                    </div>
                    <div>
                      <div className="cm-progress-track" style={{ height: '5px', marginBottom: '0.35rem' }}>
                        <div
                          className="cm-progress-fill"
                          style={{
                            width: `${overallRate}%`,
                            background: overallRate >= 65 ? 'var(--sentiment-positive)' : 'var(--brand-accent)',
                          }}
                        />
                      </div>
                      <div className="cm-kpi-card__meta">
                        <span>{totalFeedbackCount} responses from {totalInvited} invited</span>
                      </div>
                    </div>
                  </div>

                  <div className="cm-kpi-card" style={{ borderTop: '3px solid #6366f1' }}>
                    <div className="cm-kpi-card__top">
                      <span className="cm-kpi-card__label">Feedback Received</span>
                      <div className="cm-kpi-card__icon" style={{ background: 'rgba(99, 102, 241, 0.12)', color: '#6366f1' }}>
                        <MessageSquare size={18} />
                      </div>
                    </div>
                    <div className="cm-kpi-card__value">{stats.myFeedbackSubmissions}</div>
                    <div className="cm-kpi-card__meta">
                      <span>Across {stats.myTotalCampaigns} managed consultations</span>
                    </div>
                  </div>

                  <div className="cm-kpi-card" style={{ borderTop: '3px solid #0ea5e9' }}>
                    <div className="cm-kpi-card__top">
                      <span className="cm-kpi-card__label">Audience Reach</span>
                      <div className="cm-kpi-card__icon" style={{ background: 'rgba(14, 165, 233, 0.12)', color: '#0ea5e9' }}>
                        <Users size={18} />
                      </div>
                    </div>
                    <div className="cm-kpi-card__value">{stats.activeStakeholders}</div>
                    <div className="cm-kpi-card__meta">
                      <span>Verified stakeholders in central directory</span>
                    </div>
                  </div>
                </div>

                {/* ── Section 1: Active Consultations Overview (Full Width) ── */}
                <div className="dash-panel" style={{ padding: '1.4rem' }}>
                  <div className="dash-panel__title" style={{ marginBottom: '1.15rem' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.05rem' }}>
                      <Activity size={18} style={{ color: 'var(--brand-accent)' }} />
                      Active Consultations Overview
                      <span className="dash-badge" style={{ fontSize: '0.72rem', padding: '0.15rem 0.5rem', background: 'var(--bg-secondary)', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
                        {activeList.length} Active
                      </span>
                    </span>
                  </div>

                  {activeList.length === 0 ? (
                    <div style={{ textAlign: 'center', padding: '2.5rem 1.5rem', color: 'var(--text-muted)' }}>
                      <div
                        style={{
                          width: '50px',
                          height: '50px',
                          borderRadius: '50%',
                          background: 'var(--bg-secondary)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          margin: '0 auto 0.75rem',
                          color: 'var(--text-muted)',
                        }}
                      >
                        <FolderKanban size={24} />
                      </div>
                      <div style={{ fontWeight: 700, fontSize: '0.96rem', color: 'var(--text-primary)', marginBottom: '0.25rem' }}>
                        No Active Consultations Right Now
                      </div>
                      <p style={{ fontSize: '0.82rem', maxWidth: '360px', margin: '0 auto', lineHeight: 1.5 }}>
                        There are currently no open consultations in the field. Active campaigns will display real-time submission progress here.
                      </p>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
                      {activeList.map(c => {
                        const pCount = Number(c.participant_count) || 0;
                        const rCount = Number(c.response_count) || 0;
                        const participatedCount = Number(c.participated_count) || (rCount > 0 ? Math.min(pCount, rCount) : 0);
                        const percent = pCount > 0 ? Math.min(100, Math.round((participatedCount / pCount) * 100)) : 0;
                        const closeDate = new Date(c.closing_date);
                        const now = new Date();
                        const daysLeft = Math.ceil((closeDate - now) / (1000 * 60 * 60 * 24));
                        const isEndingSoon = daysLeft <= 3 && daysLeft >= 0;

                        return (
                          <div key={c.id} className="cm-live-card">
                            <div className="cm-live-card__header">
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div className="cm-live-card__title">{c.title}</div>
                                <div className="cm-live-card__code">Campaign Code: {c.campaign_code}</div>
                              </div>
                              <div>
                                {isEndingSoon ? (
                                  <span
                                    className="status-pill"
                                    style={{
                                      fontSize: '0.72rem',
                                      background: 'rgba(239, 68, 68, 0.12)',
                                      color: '#ef4444',
                                      border: '1px solid rgba(239, 68, 68, 0.3)',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '0.25rem',
                                    }}
                                  >
                                    <Clock size={11} />
                                    {daysLeft === 0 ? 'Closes today' : `${daysLeft} day${daysLeft > 1 ? 's' : ''} left`}
                                  </span>
                                ) : (
                                  <span className="status-pill status-pill--open" style={{ fontSize: '0.72rem' }}>
                                    {daysLeft > 0 ? `${daysLeft} days left` : 'Open'}
                                  </span>
                                )}
                              </div>
                            </div>

                            {/* Informational metadata strip */}
                            <div style={{ display: 'flex', alignItems: 'center', gap: '1.5rem', fontSize: '0.78rem', color: 'var(--text-secondary)', flexWrap: 'wrap' }}>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                                <Calendar size={13} style={{ color: 'var(--text-muted)' }} />
                                Consultation Window: <strong>{new Date(c.opening_date).toLocaleDateString()} &ndash; {new Date(c.closing_date).toLocaleDateString()}</strong>
                              </span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                                <Users size={13} style={{ color: 'var(--text-muted)' }} />
                                Assigned Cohort: <strong>{pCount} Stakeholders</strong>
                              </span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                                <MessageSquare size={13} style={{ color: rCount > 0 ? 'var(--brand-accent)' : 'var(--text-muted)' }} />
                                Feedback Answers:
                                {rCount > 0 ? (
                                  <button
                                    type="button"
                                    className="dash-btn-secondary dash-btn-sm"
                                    style={{
                                      padding: '0.15rem 0.5rem',
                                      fontSize: '0.74rem',
                                      fontWeight: 700,
                                      color: 'var(--brand-accent)',
                                      borderColor: 'rgba(194, 65, 12, 0.35)',
                                      marginLeft: '0.25rem',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '0.25rem',
                                    }}
                                    onClick={() => openResponsesView(c.id)}
                                    title="Inspect submitted stakeholder feedback & sentiment classifications"
                                  >
                                    <Eye size={12} /> {rCount} Recorded &bull; View Responses &rarr;
                                  </button>
                                ) : (
                                  <strong>0 Recorded</strong>
                                )}
                                {c.status === 'CLOSED' && (
                                  <button
                                    type="button"
                                    className="dash-btn-secondary dash-btn-sm"
                                    style={{
                                      padding: '0.15rem 0.5rem',
                                      fontSize: '0.74rem',
                                      fontWeight: 700,
                                      marginLeft: '0.35rem',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '0.25rem',
                                    }}
                                    onClick={() => handleOpenGetAnalysis(c.id)}
                                    title="Run NLP analysis and view consultation insights"
                                  >
                                    <BarChart3 size={12} /> Get Analysis
                                  </button>
                                )}
                              </span>
                            </div>

                            {/* Informational Progress Bar */}
                            <div>
                              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', marginBottom: '0.35rem' }}>
                                <span style={{ color: 'var(--text-muted)' }}>
                                  Stakeholder Participation Rate:{' '}
                                  <strong style={{ color: 'var(--text-primary)' }}>
                                    {participatedCount} of {pCount} stakeholders ({percent}% participated)
                                  </strong>
                                </span>
                                <span style={{ fontWeight: 800, color: percent >= 75 ? 'var(--sentiment-positive)' : 'var(--brand-accent)' }}>
                                  {percent}% completed
                                </span>
                              </div>
                              <div className="cm-progress-track">
                                <div
                                  className="cm-progress-fill"
                                  style={{
                                    width: `${percent}%`,
                                    background: percent >= 75 ? 'var(--sentiment-positive)' : 'linear-gradient(90deg, #f97316 0%, var(--brand-accent) 100%)',
                                  }}
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* ── Section 2: Feedback & Sentiment Intelligence (Balanced 2-Column Grid) ── */}
                <div className="cm-two-col-grid">
                  {/* Left Column: Stakeholder Sentiment Pulse */}
                  <div className="dash-panel" style={{ padding: '1.35rem', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                    <div>
                      <div className="dash-panel__title" style={{ marginBottom: '0.5rem' }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '1rem' }}>
                          <BarChart3 size={17} style={{ color: 'var(--brand-accent)' }} />
                          Stakeholder Sentiment Pulse
                        </span>
                      </div>
                      <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '1rem', lineHeight: 1.45 }}>
                        Automated NLP sentiment analysis across {totalSentiment} stakeholder question response{totalSentiment !== 1 ? 's' : ''}.
                      </p>

                      {hasSentimentData ? (
                        <div className="cm-sentiment-box">
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', fontWeight: 600 }}>
                            <span style={{ color: 'var(--sentiment-positive)' }}>Supportive ({posPct}%)</span>
                            <span style={{ color: 'var(--text-secondary)' }}>Neutral ({neuPct}%)</span>
                            <span style={{ color: 'var(--brand-accent)' }}>Critical / Concerns ({negPct}%)</span>
                          </div>

                          {/* Tri-color gauge */}
                          <div className="cm-sentiment-multibar">
                            <div style={{ width: `${posPct}%`, background: 'var(--sentiment-positive)' }} title={`Positive: ${posPct}%`} />
                            <div style={{ width: `${neuPct}%`, background: '#94a3b8' }} title={`Neutral: ${neuPct}%`} />
                            <div style={{ width: `${negPct}%`, background: 'var(--brand-accent)' }} title={`Critical / Concerns: ${negPct}%`} />
                          </div>

                          <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                            <span className="cm-badge-subtle" style={{ color: 'var(--sentiment-positive)', fontSize: '0.72rem' }}>
                              ● {managerSentiment.positive || 0} Supportive Answers
                            </span>
                            <span className="cm-badge-subtle" style={{ color: 'var(--text-secondary)', fontSize: '0.72rem' }}>
                              ● {managerSentiment.neutral || 0} Neutral
                            </span>
                            <span className="cm-badge-subtle" style={{ color: 'var(--brand-accent)', fontSize: '0.72rem' }}>
                              ● {managerSentiment.negative || 0} Concerns
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div style={{ textAlign: 'center', padding: '2rem 1rem', color: 'var(--text-muted)', background: 'var(--bg-secondary)', borderRadius: '10px', border: '1px solid var(--border-color)' }}>
                          <BarChart3 size={30} style={{ opacity: 0.35, margin: '0 auto 0.5rem' }} />
                          <div style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>
                            No Sentiment Feedback Recorded Yet
                          </div>
                          <p style={{ fontSize: '0.78rem', maxWidth: '320px', margin: '0 auto', lineHeight: 1.45 }}>
                            As stakeholders submit qualitative feedback in open consultations, the NLP model automatically analyzes comment tone and graphs the sentiment breakdown here.
                          </p>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right Column: Recent Feedback Stream */}
                  <div className="dash-panel" style={{ padding: '1.35rem', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                    <div>
                      <div className="dash-panel__title" style={{ marginBottom: '0.5rem' }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '1rem' }}>
                          <MessageSquare size={17} style={{ color: '#6366f1' }} />
                          Recent Feedback Stream
                        </span>
                      </div>
                      <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '1rem', lineHeight: 1.45 }}>
                        Live stream of recent qualitative comments submitted by participating stakeholders.
                      </p>

                      {managerRecentFeedback.length === 0 ? (
                        <div style={{ textAlign: 'center', padding: '2rem 1rem', color: 'var(--text-muted)', background: 'var(--bg-secondary)', borderRadius: '10px', border: '1px solid var(--border-color)' }}>
                          <MessageSquare size={30} style={{ opacity: 0.35, margin: '0 auto 0.5rem' }} />
                          <div style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--text-secondary)', marginBottom: '0.25rem' }}>
                            No Feedback Submissions Yet
                          </div>
                          <p style={{ fontSize: '0.78rem', maxWidth: '320px', margin: '0 auto', lineHeight: 1.45 }}>
                            Real-time responses and qualitative comments will populate here as stakeholders complete consultation forms.
                          </p>
                        </div>
                      ) : (
                        <div className="cm-feedback-stream-scroll">
                          {managerRecentFeedback.map((fb, idx) => (
                            <div key={fb.id || idx} className="cm-feedback-tile" style={{ margin: 0 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.25rem' }}>
                                <span style={{ fontSize: '0.7rem', fontFamily: 'monospace', color: 'var(--brand-accent)', fontWeight: 600 }}>
                                  {fb.campaign_code || 'CONSULTATION'}
                                </span>
                                <span
                                  className={`status-pill ${
                                    (fb.sentiment || '').toLowerCase().includes('pos')
                                      ? 'status-pill--active'
                                      : (fb.sentiment || '').toLowerCase().includes('neg')
                                      ? 'status-pill--inactive'
                                      : 'status-pill--draft'
                                  }`}
                                  style={{ fontSize: '0.65rem', padding: '0.1rem 0.4rem' }}
                                >
                                  {fb.sentiment || 'Feedback'}
                                </span>
                              </div>
                              <div style={{ fontSize: '0.8rem', color: 'var(--text-primary)', fontStyle: 'italic', lineHeight: 1.4 }}>
                                &ldquo;{fb.text?.length > 95 ? `${fb.text.slice(0, 95)}…` : fb.text}&rdquo;
                              </div>
                              <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '0.3rem' }}>
                                {fb.created_at ? new Date(fb.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Recently'} &bull; {fb.campaign_title || ''}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* ══════════════════════════════════════════════════════════
              VIEW 2: CAMPAIGN MANAGER MANAGEMENT (ADMIN ONLY)
             ══════════════════════════════════════════════════════════ */}
          {portalMode === 'ADMIN' && activeView === 'managers' && (
            <div className="animate-fade-in">
              <div className="dash-action-bar">
                <div>
                  <h2 className="dash-title">Campaign Manager Management</h2>
                  <p className="dash-subtitle">
                    Create, manage, and govern Campaign Manager accounts across departments.
                  </p>
                </div>

                <div style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  {managers.filter(m => m.id !== user?.id).length > 0 && (
                    <button
                      type="button"
                      className="dash-btn-secondary"
                      style={{ color: '#ef4444', borderColor: 'rgba(239, 68, 68, 0.35)' }}
                      onClick={() =>
                        setBulkDeleteConfirm({
                          entity: 'managers',
                          mode: 'all',
                          step: 'deactivate',
                          deactivateSuccessMsg: '',
                          count: managers.filter(m => m.id !== user?.id).length,
                        })
                      }
                      title="Delete all Campaign Managers and pending invitations"
                    >
                      <Trash2 size={15} /> Delete All
                    </button>
                  )}
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    onClick={openBulkManagerCsvModal}
                  >
                    <Upload size={15} /> Bulk Import (CSV / Excel)
                  </button>
                  <button
                    type="button"
                    className="dash-btn-primary"
                    onClick={() => {
                      setInviteManagerErrors({});
                      setShowInviteManagerModal(true);
                    }}
                  >
                    <Plus size={15} /> Add Campaign Manager
                  </button>
                </div>
              </div>

              {/* Search & Filter Bar */}
              <div className="dash-filter-bar">
                <div className="dash-search-box">
                  <Search size={15} />
                  <input
                    type="text"
                    className="dash-search-input"
                    placeholder="Search managers by name, email, or department..."
                    value={managerSearch}
                    onChange={e => setManagerSearch(e.target.value)}
                  />
                </div>

                <select
                  className="dash-filter-select"
                  value={managerDeptFilter}
                  onChange={e => setManagerDeptFilter(e.target.value)}
                >
                  <option value="ALL">All Departments</option>
                  {managerDepartments.map(d => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>

                <select
                  className="dash-filter-select"
                  value={managerStatusFilter}
                  onChange={e => setManagerStatusFilter(e.target.value)}
                >
                  <option value="ALL">All Account Statuses</option>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                  <option value="pending_invite">Pending Invitation</option>
                </select>

                <select
                  className="dash-filter-select"
                  value={managerDateFilter}
                  onChange={e => setManagerDateFilter(e.target.value)}
                >
                  <option value="ALL">All Dates</option>
                  <option value="today">Today</option>
                  <option value="last_7">Last 7 Days</option>
                  <option value="last_30">Last 30 Days</option>
                  <option value="this_month">This Month</option>
                  <option value="this_year">This Year</option>
                </select>
              </div>

              <div className="dash-table-wrap" style={{ overflow: 'hidden' }}>
                {effectiveSelectedManagerKeys.length > 0 && (
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '0.6rem 1rem',
                    background: 'rgba(194, 65, 12, 0.06)',
                    borderBottom: '1px solid var(--border-color)',
                    fontSize: '0.82rem',
                    flexWrap: 'wrap',
                    gap: '0.5rem'
                  }}>
                    <span>
                      <strong>{effectiveSelectedManagerKeys.length}</strong> campaign manager{effectiveSelectedManagerKeys.length === 1 ? '' : 's'} selected
                      {filteredManagers.length < managers.length && (
                        <span style={{ color: 'var(--text-muted)', marginLeft: '0.35rem' }}>
                          (filtered view: {filteredManagers.length} of {managers.length})
                        </span>
                      )}
                    </span>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="dash-btn-secondary dash-btn-sm"
                        style={{
                          color: '#ef4444',
                          borderColor: 'rgba(239, 68, 68, 0.45)',
                          background: 'rgba(239, 68, 68, 0.06)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                        }}
                        onClick={() =>
                          setBulkDeleteConfirm({
                            entity: 'managers',
                            mode: 'selected',
                            count: effectiveSelectedManagerKeys.length,
                          })
                        }
                      >
                        <Trash2 size={12} /> Delete Selected ({effectiveSelectedManagerKeys.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedManagerKeys([])}
                        style={{ background: 'none', border: 'none', color: 'var(--brand-accent)', fontWeight: 600, cursor: 'pointer', fontSize: '0.8rem' }}
                      >
                        Clear selection
                      </button>
                    </div>
                  </div>
                )}
                <div
                  className={`dash-table-scroll${
                    filteredManagers.length > DIRECTORY_SCROLL_ROW_THRESHOLD ? ' dash-table-scroll--active' : ''
                  }`}
                >
                <table className="dash-table">
                  <thead>
                    <tr>
                      <th style={{ width: '40px', textAlign: 'center' }}>
                        {(() => {
                          const selectableKeys = filteredManagers.filter(m => m.id !== user?.id).map(getManagerRowKey);
                          const allSelected = selectableKeys.length > 0 && selectableKeys.every(k => effectiveSelectedManagerKeys.includes(k));
                          const someSelected = selectableKeys.some(k => effectiveSelectedManagerKeys.includes(k));
                          return (
                            <input
                              type="checkbox"
                              disabled={selectableKeys.length === 0}
                              checked={allSelected}
                              ref={el => {
                                if (el) el.indeterminate = someSelected && !allSelected;
                              }}
                              onChange={toggleSelectAllFilteredManagers}
                              title={`Select all ${selectableKeys.length} filtered manager(s)`}
                              style={{ width: '16px', height: '16px', accentColor: 'var(--brand-accent)', cursor: 'pointer' }}
                            />
                          );
                        })()}
                      </th>
                      <th>Full Name</th>
                      <th>Contact Number</th>
                      <th>Official Email</th>
                      <th>Department &amp; Designation</th>
                      <th>Account Created</th>
                      <th>Account Status</th>
                      <th>Campaigns Created</th>
                      <th style={{ textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loadingMembers ? (
                      <tr>
                        <td colSpan={9} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-muted)' }}>
                          Loading Campaign Managers...
                        </td>
                      </tr>
                    ) : filteredManagers.length === 0 ? (
                      <tr>
                        <td colSpan={9} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-muted)' }}>
                          No Campaign Managers match the current search or filter criteria.
                        </td>
                      </tr>
                    ) : (
                      filteredManagers.map(m => {
                        const rowKey = getManagerRowKey(m);
                        const isSelf = m.id === user?.id;
                        const isChecked = !isSelf && effectiveSelectedManagerKeys.includes(rowKey);
                        return (
                        <tr key={m.id || m.email} style={isChecked ? { background: 'rgba(194, 65, 12, 0.05)' } : undefined}>
                          <td style={{ textAlign: 'center' }}>
                            {!isSelf && (
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() => toggleSelectManager(rowKey)}
                                style={{ width: '16px', height: '16px', accentColor: 'var(--brand-accent)', cursor: 'pointer' }}
                              />
                            )}
                          </td>
                          <td>
                            <div style={{ fontWeight: '700' }}>
                              {[m.first_name, m.last_name && m.last_name !== '-' ? m.last_name : ''].filter(Boolean).join(' ')}
                            </div>
                          </td>
                          <td>
                            {m.phone ? (
                              <span style={{ fontWeight: '500', color: 'var(--text-secondary)' }}>{m.phone}</span>
                            ) : (
                              <span style={{ color: 'var(--text-muted)' }}>—</span>
                            )}
                          </td>
                          <td>{m.email}</td>
                          <td>
                            <div style={{ fontWeight: '600' }}>{m.department || 'General'}</div>
                            <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
                              {m.designation || 'Campaign Manager'}
                            </div>
                          </td>
                          <td style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                            {m.created_at ? new Date(m.created_at).toLocaleDateString() : '—'}
                          </td>
                          <td>
                            <span
                              className={`status-pill ${
                                m.status === 'active'
                                  ? 'status-pill--active'
                                  : m.status === 'inactive'
                                  ? 'status-pill--inactive'
                                  : 'status-pill--sent'
                              }`}
                            >
                              {m.status === 'pending_invite' ? 'Pending Activation' : m.status}
                            </span>
                          </td>
                          <td>
                            <span style={{ fontWeight: '700' }}>{m.campaigns_created_count || 0}</span> campaigns
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center', justifyContent: 'flex-end' }}>
                              {m.status === 'pending_invite' ? (
                                <>
                                  {m.token && (
                                    <button
                                      type="button"
                                      className="dash-btn-secondary dash-btn-sm"
                                      onClick={() => handleCopyManagerInviteLink(m)}
                                      title="Copy activation link to clipboard"
                                    >
                                      <Copy size={13} /> Copy Link
                                    </button>
                                  )}

                                  <button
                                    type="button"
                                    className="dash-btn-secondary dash-btn-sm"
                                    onClick={() => handleResendManagerInvite(m)}
                                    title="Resend invitation email"
                                    disabled={resendingInviteEmail === m.email}
                                  >
                                    {resendingInviteEmail === m.email ? (
                                      <>
                                        <RotateCw size={13} className="spin" /> Resending...
                                      </>
                                    ) : (
                                      <>
                                        <Send size={13} /> Resend
                                      </>
                                    )}
                                  </button>

                                  <button
                                    type="button"
                                    className="dash-btn-secondary dash-btn-sm"
                                    style={{ color: '#ef4444' }}
                                    onClick={() => handleRevokeManagerInvite(m)}
                                    title="Revoke and cancel invitation"
                                  >
                                    <Trash2 size={13} /> Revoke
                                  </button>
                                </>
                              ) : (
                                m.id && (
                                  <>
                                    <button
                                      type="button"
                                      className="dash-btn-secondary dash-btn-sm"
                                      onClick={() => {
                                        setFilterByManagerId(m.id);
                                        setActiveView('all_campaigns');
                                      }}
                                      title="View campaigns created by this manager"
                                    >
                                      <FolderKanban size={13} /> Campaigns
                                    </button>

                                    <button
                                      type="button"
                                      className="dash-btn-secondary dash-btn-sm"
                                      onClick={() => openEditManager(m)}
                                      title="Edit manager details"
                                    >
                                      <Edit3 size={13} /> Edit
                                    </button>

                                    {m.id !== user?.id && (
                                      <>
                                        <button
                                          type="button"
                                          className="dash-btn-secondary dash-btn-sm"
                                          style={{
                                            color:
                                              m.status === 'inactive'
                                                ? 'var(--sentiment-positive)'
                                                : 'var(--sentiment-negative)',
                                          }}
                                          onClick={() => handleToggleManagerStatus(m)}
                                        >
                                          <Power size={13} />
                                          {m.status === 'inactive' ? 'Activate' : 'Deactivate'}
                                        </button>

                                        {(m.canDelete || (m.campaigns_created_count || 0) === 0) && (
                                          <button
                                            type="button"
                                            className="dash-btn-secondary dash-btn-sm"
                                            style={{ color: '#ef4444' }}
                                            onClick={() => handleDeleteManager(m)}
                                            title="Delete manager"
                                          >
                                            <Trash2 size={13} />
                                          </button>
                                        )}
                                      </>
                                    )}
                                  </>
                                )
                              )}
                            </div>
                          </td>
                        </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
                </div>
              </div>
            </div>
          )}

          {/* ══════════════════════════════════════════════════════════
              VIEW 3: CENTRAL STAKEHOLDER DIRECTORY (ADMIN ONLY)
             ══════════════════════════════════════════════════════════ */}
          {portalMode === 'ADMIN' && activeView === 'stakeholders' && (
            <div className="animate-fade-in">
              <div className="dash-action-bar">
                <div>
                  <h2 className="dash-title">Central Stakeholder Directory</h2>
                  <p className="dash-subtitle">
                    Maintain institutional stakeholder records. Stakeholders do not need accounts and receive campaign-specific invitation links when selected by Campaign Managers.
                  </p>
                </div>

                <div style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  {(() => {
                    const notRegCount = stakeholders.filter(s => s.status === 'not_registered').length;
                    if (notRegCount === 0) return null;
                    return (
                      <button
                        type="button"
                        className="dash-btn-secondary"
                        disabled={sendingBulkInvites}
                        onClick={handleSendInviteToAllUnregistered}
                        style={{
                          color: '#ea580c',
                          borderColor: 'rgba(234, 88, 12, 0.45)',
                          background: 'rgba(234, 88, 12, 0.06)',
                          cursor: sendingBulkInvites ? 'not-allowed' : 'pointer',
                        }}
                        title="Send registration verification invites to all not-registered stakeholders"
                      >
                        <Send size={15} />{' '}
                        {sendingBulkInvites
                          ? 'Sending Invites...'
                          : `Send Invite to All (${notRegCount})`}
                      </button>
                    );
                  })()}
                  {stakeholders.length > 0 && (
                    <button
                      type="button"
                      className="dash-btn-secondary"
                      style={{ color: '#ef4444', borderColor: 'rgba(239, 68, 68, 0.35)' }}
                      onClick={() =>
                        setBulkDeleteConfirm({
                          entity: 'stakeholders',
                          mode: 'all',
                          step: 'deactivate',
                          deactivateSuccessMsg: '',
                          count: stakeholders.length,
                        })
                      }
                      title="Deactivate and delete all stakeholders in the directory"
                    >
                      <Trash2 size={15} /> Delete All ({stakeholders.length})
                    </button>
                  )}
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    onClick={openBulkCsvModal}
                  >
                    <Upload size={15} /> Bulk Import (CSV / Excel)
                  </button>
                  <button
                    type="button"
                    className="dash-btn-primary"
                    onClick={openAddStakeholder}
                  >
                    <Plus size={15} /> Add Stakeholder
                  </button>
                </div>
              </div>

              {/* Search & Multi-Filter Bar */}
              <div className="dash-filter-bar">
                <div className="dash-search-box">
                  <Search size={15} />
                  <input
                    type="text"
                    className="dash-search-input"
                    placeholder="Search by name, official/alternate email, or Employee ID..."
                    value={shSearch}
                    onChange={e => setShSearch(e.target.value)}
                  />
                </div>

                <select
                  className="dash-filter-select"
                  value={shDeptFilter}
                  onChange={e => setShDeptFilter(e.target.value)}
                >
                  <option value="ALL">All Departments</option>
                  {shDepartments.map(d => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>

                <select
                  className="dash-filter-select"
                  value={shDesigFilter}
                  onChange={e => setShDesigFilter(e.target.value)}
                >
                  <option value="ALL">All Designations</option>
                  {shDesignations.map(d => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>

                <select
                  className="dash-filter-select"
                  value={shCatFilter}
                  onChange={e => setShCatFilter(e.target.value)}
                >
                  <option value="ALL">All Categories</option>
                  {shCategories.map(c => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>

                <select
                  className="dash-filter-select"
                  value={shStatusFilter}
                  onChange={e => setShStatusFilter(e.target.value)}
                >
                  <option value="ALL">All Statuses</option>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                  <option value="not_registered">Not Registered</option>
                </select>
              </div>

              <div className="dash-table-wrap" style={{ overflow: 'hidden' }}>
                {effectiveSelectedShIds.length > 0 && (
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '0.6rem 1rem',
                    background: 'rgba(194, 65, 12, 0.06)',
                    borderBottom: '1px solid var(--border-color)',
                    fontSize: '0.82rem',
                    flexWrap: 'wrap',
                    gap: '0.5rem'
                  }}>
                    <span>
                      <strong>{effectiveSelectedShIds.length}</strong> stakeholder{effectiveSelectedShIds.length === 1 ? '' : 's'} selected
                      {filteredStakeholders.length < stakeholders.length && (
                        <span style={{ color: 'var(--text-muted)', marginLeft: '0.35rem' }}>
                          (filtered view: {filteredStakeholders.length} of {stakeholders.length})
                        </span>
                      )}
                    </span>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                      {(() => {
                        const selectedNotRegIds = effectiveSelectedShIds.filter(id => {
                          const rec = stakeholders.find(st => st.id === id);
                          return rec && rec.status === 'not_registered';
                        });
                        if (selectedNotRegIds.length === 0) return null;
                        return (
                          <button
                            type="button"
                            className="dash-btn-primary dash-btn-sm"
                            disabled={sendingBulkInvites}
                            onClick={handleBulkSendStakeholderInvites}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                          >
                            <Send size={12} />
                            {sendingBulkInvites ? 'Sending Invites...' : `Send Invite (${selectedNotRegIds.length})`}
                          </button>
                        );
                      })()}
                      <button
                        type="button"
                        className="dash-btn-secondary dash-btn-sm"
                        style={{
                          color: '#ef4444',
                          borderColor: 'rgba(239, 68, 68, 0.45)',
                          background: 'rgba(239, 68, 68, 0.06)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                        }}
                        onClick={() =>
                          setBulkDeleteConfirm({
                            entity: 'stakeholders',
                            mode: 'selected',
                            count: effectiveSelectedShIds.length,
                          })
                        }
                      >
                        <Trash2 size={12} /> Delete Selected ({effectiveSelectedShIds.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedShIds([])}
                        style={{ background: 'none', border: 'none', color: 'var(--brand-accent)', fontWeight: 600, cursor: 'pointer', fontSize: '0.8rem' }}
                      >
                        Clear selection
                      </button>
                    </div>
                  </div>
                )}
                <div
                  className={`dash-table-scroll${
                    filteredStakeholders.length > DIRECTORY_SCROLL_ROW_THRESHOLD ? ' dash-table-scroll--active' : ''
                  }`}
                >
                <table className="dash-table">
                  <thead>
                    <tr>
                      <th style={{ width: '40px', textAlign: 'center' }}>
                        {(() => {
                          const visibleIds = filteredStakeholders.map(s => s.id);
                          const allSelected = visibleIds.length > 0 && visibleIds.every(id => effectiveSelectedShIds.includes(id));
                          const someSelected = visibleIds.some(id => effectiveSelectedShIds.includes(id));
                          return (
                            <input
                              type="checkbox"
                              disabled={visibleIds.length === 0}
                              checked={allSelected}
                              ref={el => {
                                if (el) el.indeterminate = someSelected && !allSelected;
                              }}
                              onChange={toggleSelectAllFilteredStakeholders}
                              title={`Select all ${visibleIds.length} filtered stakeholder(s)`}
                              style={{ width: '16px', height: '16px', accentColor: 'var(--brand-accent)', cursor: 'pointer' }}
                            />
                          );
                        })()}
                      </th>
                      <th>Stakeholder Name &amp; ID</th>
                      <th>Official &amp; Alternate Email</th>
                      <th>Department</th>
                      <th>Designation</th>
                      <th>Category</th>
                      <th className="bulk-delivery-th">
                        <div className="bulk-delivery-header">
                          <div className="bulk-delivery-title-row">
                            <span>Email Delivery</span>
                            {filteredStakeholders.length > 0 && (
                              <span
                                className={`bulk-delivery-scope-badge ${
                                  allStakeholderDeliveryState === 'BOTH'
                                    ? 'is-both'
                                    : allStakeholderDeliveryState === 'POTENTMAIL'
                                      ? 'is-potent'
                                      : 'is-mixed'
                                }`}
                              >
                                {bulkUpdatingDelivery
                                  ? 'Updating…'
                                  : allStakeholderDeliveryState === 'BOTH'
                                    ? 'All: Both'
                                    : allStakeholderDeliveryState === 'POTENTMAIL'
                                      ? 'All: Potent'
                                      : filteredStakeholders.length < stakeholders.length
                                        ? `Set ${filteredStakeholders.length}`
                                        : 'Set All'}
                              </span>
                            )}
                          </div>
                          {filteredStakeholders.length > 0 && (
                            <div
                              className="bulk-delivery-switch"
                              role="group"
                              aria-label="One-click bulk email delivery mode"
                              title={
                                filteredStakeholders.length < stakeholders.length
                                  ? `One-click set email delivery for all ${filteredStakeholders.length} filtered stakeholder(s)`
                                  : `One-click set email delivery for all ${stakeholders.length} stakeholder(s)`
                              }
                            >
                              <button
                                type="button"
                                disabled={bulkUpdatingDelivery || allStakeholderDeliveryState === 'POTENTMAIL'}
                                className={`bulk-delivery-btn bulk-delivery-btn--potent ${
                                  allStakeholderDeliveryState === 'POTENTMAIL' ? 'is-active' : ''
                                }`}
                                onClick={() => handleBulkStakeholderDeliveryMode('POTENTMAIL')}
                                title="Set all visible stakeholders to PotentMail only"
                              >
                                <Mail size={11} strokeWidth={2.3} />
                                <span>PotentMail</span>
                              </button>
                              <button
                                type="button"
                                disabled={bulkUpdatingDelivery || allStakeholderDeliveryState === 'BOTH'}
                                className={`bulk-delivery-btn bulk-delivery-btn--both ${
                                  allStakeholderDeliveryState === 'BOTH' ? 'is-active' : ''
                                }`}
                                onClick={() => handleBulkStakeholderDeliveryMode('BOTH')}
                                title="Set all visible stakeholders to Both (PotentMail + Real Email)"
                              >
                                <Send size={10.5} strokeWidth={2.3} />
                                <span>Both</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </th>
                      <th>Status</th>
                      <th style={{ textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loadingMembers ? (
                      <tr>
                        <td colSpan={9} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-muted)' }}>
                          Loading Stakeholder Directory...
                        </td>
                      </tr>
                    ) : filteredStakeholders.length === 0 ? (
                      <tr>
                        <td colSpan={9} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--text-muted)' }}>
                          No stakeholder records match your search or filter criteria.
                        </td>
                      </tr>
                    ) : (
                      filteredStakeholders.map(s => {
                        const isChecked = effectiveSelectedShIds.includes(s.id);
                        return (
                        <tr key={s.id} style={isChecked ? { background: 'rgba(194, 65, 12, 0.05)' } : undefined}>
                          <td style={{ textAlign: 'center' }}>
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => toggleSelectStakeholder(s.id)}
                              style={{ width: '16px', height: '16px', accentColor: 'var(--brand-accent)', cursor: 'pointer' }}
                            />
                          </td>
                          <td>
                            <div style={{ fontWeight: '700' }}>
                              {[s.first_name, s.last_name && s.last_name !== '-' ? s.last_name : ''].filter(Boolean).join(' ')}
                            </div>
                            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                              {s.employee_id ? `ID: ${s.employee_id}` : ''}
                              {s.employee_id && s.contact ? ' · ' : ''}
                              {s.contact || ''}
                            </div>
                          </td>
                          <td>
                            <div>{s.email}</div>
                            {s.alternate_email && (
                              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                                Alt: {s.alternate_email}
                              </div>
                            )}
                          </td>
                          <td style={{ fontWeight: '600' }}>{s.department || 'General'}</td>
                          <td>{s.designation || 'Member'}</td>
                          <td>
                            <span className="category-badge">{s.category || 'Employee'}</span>
                          </td>
                          <td>
                            <DeliveryModeToggle
                              value={s.email_delivery_mode || 'POTENTMAIL'}
                              disabled={updatingDeliveryId === s.id}
                              onChange={nextMode => handleToggleStakeholderDeliveryMode(s, nextMode)}
                            />
                          </td>
                          <td>
                            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '0.22rem' }}>
                              <span
                                className={`status-pill ${
                                  s.status === 'active'
                                    ? 'status-pill--active'
                                    : s.status === 'not_registered'
                                    ? 'status-pill--not_registered'
                                    : 'status-pill--inactive'
                                }`}
                              >
                                {s.status === 'not_registered' ? 'Not Registered' : s.status}
                              </span>
                              {s.status === 'not_registered' && s.invite_sent_at && (
                                <span
                                  title={s.invite_real_email_error || undefined}
                                  style={{ fontSize: '0.68rem', color: 'var(--text-muted)', lineHeight: 1.25 }}
                                >
                                  PM: {s.invite_potentmail_status === 'SENT' ? 'Sent' : 'Failed'}
                                  {String(s.email_delivery_mode || '').toUpperCase() === 'BOTH' && (
                                    <span
                                      style={{
                                        marginLeft: '0.35rem',
                                        color:
                                          s.invite_real_email_status === 'SENT'
                                            ? '#15803d'
                                            : s.invite_real_email_status === 'FAILED'
                                              ? '#dc2626'
                                              : '#b45309',
                                        fontWeight: 600,
                                      }}
                                    >
                                      &bull; Real:{' '}
                                      {s.invite_real_email_status === 'SENT'
                                        ? 'Sent'
                                        : s.invite_real_email_status === 'FAILED'
                                          ? 'Failed'
                                          : s.invite_real_email_status === 'NOT_CONFIGURED'
                                            ? 'Not Configured'
                                            : 'Pending'}
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center', justifyContent: 'flex-end' }}>
                              <button
                                type="button"
                                className="dash-btn-secondary dash-btn-sm"
                                onClick={() => openEditStakeholder(s)}
                                title="Edit stakeholder details"
                              >
                                <Edit3 size={13} /> Edit
                              </button>

                              {s.status === 'active' ? (
                                <button
                                  type="button"
                                  className="dash-btn-secondary dash-btn-sm"
                                  style={{ color: 'var(--sentiment-negative)' }}
                                  onClick={() => handleToggleStakeholderStatus(s)}
                                  title="Deactivate stakeholder"
                                >
                                  <Power size={13} /> Deactivate
                                </button>
                              ) : s.status === 'inactive' ? (
                                <button
                                  type="button"
                                  className="dash-btn-secondary dash-btn-sm"
                                  style={{ color: 'var(--sentiment-positive)' }}
                                  onClick={() => handleToggleStakeholderStatus(s)}
                                  title="Activate stakeholder"
                                >
                                  <Power size={13} /> Activate
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="dash-btn-primary dash-btn-sm"
                                  disabled={sendingInviteId === s.id}
                                  onClick={() => handleSendStakeholderInvite(s)}
                                  title={
                                    String(s.email_delivery_mode || 'POTENTMAIL').toUpperCase() === 'BOTH'
                                      ? 'Send verification invite via PotentMail and real email'
                                      : 'Send verification invite via PotentMail'
                                  }
                                >
                                  <Send size={12} /> {sendingInviteId === s.id ? 'Sending...' : 'Send Invite'}
                                </button>
                              )}

                              {(s.status === 'not_registered' || s.status === 'inactive') ? (
                                <button
                                  type="button"
                                  className="dash-btn-secondary dash-btn-sm"
                                  style={{ color: '#ef4444' }}
                                  disabled={deletingShId === s.id}
                                  onClick={() => handleDeleteStakeholder(s)}
                                  title={
                                    s.status === 'not_registered'
                                      ? 'Delete unregistered stakeholder permanently from directory'
                                      : 'Delete stakeholder from directory (preserves consultation participation & feedback history)'
                                  }
                                >
                                  <Trash2 size={13} /> {deletingShId === s.id ? 'Deleting...' : 'Delete'}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="dash-btn-secondary dash-btn-sm"
                                  disabled
                                  style={{
                                    opacity: 0.45,
                                    cursor: 'not-allowed',
                                    color: 'var(--text-muted)',
                                    borderColor: 'var(--border-color)',
                                  }}
                                  title="Deactivate stakeholder first to permanently delete from the directory (consultation records will be preserved)."
                                >
                                  <Trash2 size={13} /> Delete
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
                </div>
              </div>
            </div>
          )}

          {/* ══════════════════════════════════════════════════════════
              VIEW 4: ALL CAMPAIGNS (ADMIN) & MY CAMPAIGNS (MANAGER)
             ══════════════════════════════════════════════════════════ */}
          {(activeView === 'all_campaigns' || activeView === 'my_campaigns') && (
            <div className="animate-fade-in">
              <div className="dash-action-bar">
                <div>
                  <h2 className="dash-title">
                    {portalMode === 'ADMIN'
                      ? 'All Organisation Campaigns'
                      : campaignScopeFilter === 'MINE'
                        ? 'My Consultation Campaigns'
                        : campaignScopeFilter === 'OTHERS'
                          ? "Other Managers' Campaigns"
                          : 'All Organisation Campaigns'}
                  </h2>
                  <p className="dash-subtitle">
                    {portalMode === 'ADMIN'
                      ? 'Inspect consultation campaigns across all departments, reassign ownership when managers are absent, and audit deleted records.'
                      : 'Manage consultation timelines, review stakeholder invitation statuses, and inspect anonymised feedback.'}
                  </p>
                </div>

                <div style={{ display: 'flex', gap: '0.65rem', flexWrap: 'wrap' }}>
                  {filterByManagerId && (
                    <button
                      type="button"
                      className="dash-btn-secondary"
                      onClick={() => setFilterByManagerId(null)}
                    >
                      <X size={14} /> Clear Manager Filter
                    </button>
                  )}
                  {portalMode === 'MANAGER' && (
                    <button
                      type="button"
                      className="dash-btn-primary"
                      onClick={() => {
                        setEditingCampaign(null);
                        setActiveView('create_campaign');
                      }}
                    >
                      <Plus size={15} /> Create Campaign
                    </button>
                  )}
                </div>
              </div>

              {portalMode === 'MANAGER' && hasPeerManagers && campaignSubTab === 'active' && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--text-muted)', marginRight: '0.25rem' }}>
                    Visibility:
                  </span>
                  {[
                    { id: 'MINE', label: `My Campaigns (${campaigns.filter(c => c.created_by === user?.id).length})` },
                    { id: 'OTHERS', label: `Other Managers (${campaigns.filter(c => c.created_by !== user?.id).length})` },
                    { id: 'ALL', label: `All Organisation (${campaigns.length})` },
                  ].map(tab => (
                    <button
                      key={tab.id}
                      type="button"
                      className={`dash-btn-sm ${campaignScopeFilter === tab.id ? 'dash-btn-primary' : 'dash-btn-secondary'}`}
                      onClick={() => {
                        setCampaignScopeFilter(tab.id);
                        setFilterByManagerId(null);
                      }}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              )}

              {localDraftInfo && portalMode === 'MANAGER' && campaignScopeFilter !== 'OTHERS' && (
                <div
                  style={{
                    background: 'linear-gradient(135deg, rgba(194, 65, 12, 0.08) 0%, rgba(35, 39, 42, 0.04) 100%)',
                    border: '1px solid rgba(194, 65, 12, 0.28)',
                    borderRadius: '10px',
                    padding: '1rem 1.25rem',
                    marginBottom: '1.25rem',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: '0.85rem',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem' }}>
                    <div
                      style={{
                        width: '36px',
                        height: '36px',
                        borderRadius: '8px',
                        background: 'rgba(194, 65, 12, 0.15)',
                        color: 'var(--brand-accent)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <FileText size={18} />
                    </div>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 700, fontSize: '0.92rem', color: 'var(--text-primary)' }}>
                          In-Progress Draft: &ldquo;{localDraftInfo.title}&rdquo;
                        </span>
                        <span className="status-pill status-pill--draft" style={{ fontSize: '0.7rem', padding: '0.15rem 0.45rem' }}>
                          Auto-saved locally ({localDraftInfo.savedAt})
                        </span>
                      </div>
                      <p style={{ margin: '0.2rem 0 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                        {localDraftInfo.questionCount} question(s) &bull; {localDraftInfo.stakeholderCount} stakeholder(s) selected &bull; Resume right where you left off.
                      </p>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="dash-btn-secondary dash-btn-sm"
                      disabled={savingCampaign}
                      onClick={handleCommitLocalDraftToDb}
                      title="Save this local draft into your Consultations & Drafts table"
                    >
                      <CheckCircle2 size={13} /> Save to Drafts
                    </button>
                    <button
                      type="button"
                      className="dash-btn-secondary dash-btn-sm"
                      onClick={() => {
                        try {
                          localStorage.removeItem('potentpolicy_wizard_draft_new');
                        } catch (e) {}
                        setLocalDraftInfo(null);
                        showToast('In-progress draft discarded.');
                      }}
                    >
                      <Trash2 size={13} /> Discard Draft
                    </button>
                    <button
                      type="button"
                      className="dash-btn-primary dash-btn-sm"
                      onClick={() => {
                        setEditingCampaign(null);
                        setActiveView('create_campaign');
                      }}
                    >
                      Resume Consultation &rarr;
                    </button>
                  </div>
                </div>
              )}

              {/* Sub-tabs: Consultations & Drafts vs. Deleted Campaign History */}
              <div className="dash-subtabs">
                <button
                  type="button"
                  className={`dash-subtab-btn ${campaignSubTab === 'active' ? 'active' : ''}`}
                  onClick={() => setCampaignSubTab('active')}
                >
                  <FolderKanban size={15} /> Consultations &amp; Drafts ({
                    (portalMode === 'MANAGER' && campaignScopeFilter === 'MINE'
                      ? campaigns.filter(c => c.created_by === user?.id).length
                      : portalMode === 'MANAGER' && campaignScopeFilter === 'OTHERS'
                        ? campaigns.filter(c => c.created_by !== user?.id).length
                        : campaigns.length) +
                    (localDraftInfo && portalMode === 'MANAGER' && campaignScopeFilter !== 'OTHERS' ? 1 : 0)
                  })
                </button>
                <button
                  type="button"
                  className={`dash-subtab-btn ${campaignSubTab === 'deleted' ? 'active' : ''}`}
                  onClick={() => setCampaignSubTab('deleted')}
                >
                  <Archive size={15} /> Deleted Campaign History ({deletedCampaigns.length})
                </button>
              </div>

              {/* Filter Bar */}
              <div className="dash-filter-bar">
                <div className="dash-search-box">
                  <Search size={15} />
                  <input
                    type="text"
                    className="dash-search-input"
                    placeholder="Search campaigns by title, code, or manager..."
                    value={campaignSearch}
                    onChange={e => setCampaignSearch(e.target.value)}
                  />
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <select
                    className="dash-filter-select"
                    value={campaignStatusFilter}
                    onChange={e => setCampaignStatusFilter(e.target.value)}
                    title="Filter by campaign status"
                  >
                    <option value="ALL">All Statuses</option>
                    <option value="DRAFT">Draft</option>
                    <option value="OPEN">Open / Active</option>
                    <option value="CLOSED">Closed / Completed</option>
                  </select>

                  {showCampaignManagerCol && activeOrgManagers.length > 0 && (
                    <select
                      className="dash-filter-select"
                      value={filterByManagerId || ''}
                      onChange={e => setFilterByManagerId(e.target.value ? parseInt(e.target.value, 10) : null)}
                      title="Filter by Campaign Manager"
                    >
                      <option value="">All Managers</option>
                      {activeOrgManagers
                        .filter(m => portalMode === 'ADMIN' || campaignScopeFilter !== 'OTHERS' || m.id !== user?.id)
                        .map(m => (
                          <option key={m.id} value={m.id}>
                            {m.full_name}
                          </option>
                        ))}
                    </select>
                  )}

                  <div
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.4rem',
                      background: 'var(--bg-secondary)',
                      padding: '0.35rem 0.65rem',
                      borderRadius: '8px',
                      border: '1px solid var(--border-color)',
                      fontSize: '0.8rem',
                    }}
                  >
                    <Calendar size={13} style={{ color: 'var(--text-muted)' }} />
                    <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: '600' }}>Opened:</span>
                    <input
                      type="date"
                      value={campaignDateFrom}
                      onChange={e => setCampaignDateFrom(e.target.value)}
                      title="From Date"
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--text-primary)',
                        fontSize: '0.78rem',
                        fontFamily: 'inherit',
                      }}
                    />
                    <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: '600' }}>to</span>
                    <input
                      type="date"
                      value={campaignDateTo}
                      onChange={e => setCampaignDateTo(e.target.value)}
                      title="To Date"
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--text-primary)',
                        fontSize: '0.78rem',
                        fontFamily: 'inherit',
                      }}
                    />
                    {(campaignDateFrom || campaignDateTo) && (
                      <button
                        type="button"
                        onClick={() => {
                          setCampaignDateFrom('');
                          setCampaignDateTo('');
                        }}
                        title="Clear date filter"
                        style={{
                          background: 'none',
                          border: 'none',
                          cursor: 'pointer',
                          color: 'var(--text-muted)',
                          padding: '0.1rem',
                          display: 'inline-flex',
                        }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {loadingCampaigns ? (
                <div style={{ textAlign: 'center', padding: '3rem', color: 'var(--text-muted)' }}>
                  Loading consultation campaigns...
                </div>
              ) : displayedCampaigns.length === 0 && !(localDraftInfo && portalMode === 'MANAGER' && campaignSubTab === 'active' && campaignScopeFilter !== 'OTHERS' && (campaignStatusFilter === 'ALL' || campaignStatusFilter === 'DRAFT') && (!campaignSearch.trim() || localDraftInfo.title.toLowerCase().includes(campaignSearch.toLowerCase().trim()))) ? (
                <div className="dash-panel" style={{ textAlign: 'center', padding: '3.5rem 1.5rem' }}>
                  <FileText size={38} style={{ opacity: 0.35, margin: '0 auto 0.75rem' }} />
                  <h3 style={{ marginBottom: '0.35rem' }}>
                    {campaignSubTab === 'deleted' ? 'No Deleted Campaigns' : 'No Campaigns Found'}
                  </h3>
                  <p style={{ fontSize: '0.86rem', color: 'var(--text-muted)', maxWidth: '420px', margin: '0 auto' }}>
                    {campaignSubTab === 'deleted'
                      ? 'Deleted consultation campaigns and their governance audit trail will appear here.'
                      : 'No consultation campaigns match your current filter selection.'}
                  </p>
                </div>
              ) : campaignSubTab === 'deleted' ? (
                /* ── Deleted Campaign History Table ── */
                <div className="dash-table-wrap">
                  <table className="dash-table">
                    <thead>
                      <tr>
                        <th>Campaign Title &amp; Code</th>
                        <th>Created By</th>
                        <th>Prior Status</th>
                        <th>Deleted By</th>
                        <th>Deletion Date</th>
                        <th>Reason for Deletion</th>
                        {isAdmin && <th style={{ textAlign: 'right' }}>Actions</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {displayedCampaigns.map(dc => (
                        <tr key={dc.id}>
                          <td
                            style={{ cursor: 'pointer' }}
                            onClick={() => openCampaignDetails(dc.id, true)}
                            title="Click to view campaign details and questions"
                          >
                            <div style={{ fontWeight: '700', color: 'var(--text-primary)' }}>{dc.title}</div>
                            <div style={{ fontSize: '0.75rem', fontFamily: 'monospace', color: 'var(--text-muted)' }}>
                              Code: {dc.campaign_code}
                            </div>
                          </td>
                          <td>
                            {dc.creator_first_name} {dc.creator_last_name}
                          </td>
                          <td>
                            <span className="status-pill status-pill--deleted">{dc.status}</span>
                          </td>
                          <td>
                            {dc.deleter_first_name
                              ? `${dc.deleter_first_name} ${dc.deleter_last_name}`
                              : 'Administrator'}
                          </td>
                          <td style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                            {dc.deleted_at ? new Date(dc.deleted_at).toLocaleString() : '—'}
                          </td>
                          <td style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                            {dc.deletion_reason || 'Administrative removal'}
                          </td>
                          {isAdmin && (
                            <td style={{ textAlign: 'right' }}>
                              <div style={{ display: 'inline-flex', gap: '0.45rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                                <button
                                  type="button"
                                  className="dash-btn-secondary dash-btn-sm"
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '0.35rem',
                                    color: 'var(--brand-accent)',
                                    borderColor: 'rgba(194, 65, 12, 0.35)',
                                    fontWeight: 600,
                                  }}
                                  disabled={revertingCampaignId === dc.id}
                                  onClick={() => handleRequestRevertToDraft(dc)}
                                  title="Administrator Privilege: Revert deleted campaign back to Draft"
                                >
                                  <RotateCcw size={13} /> {revertingCampaignId === dc.id ? 'Reverting...' : 'Revert to Draft'}
                                </button>
                                <button
                                  type="button"
                                  className="dash-btn-secondary dash-btn-sm"
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '0.35rem',
                                    color: '#ef4444',
                                    borderColor: 'rgba(239, 68, 68, 0.35)',
                                    fontWeight: 600,
                                  }}
                                  onClick={() => {
                                    setPermanentDeleteCampaign(dc);
                                    setShowPermanentDeleteModal(true);
                                  }}
                                  title="Administrator Privilege: Delete campaign permanently from the database"
                                >
                                  <Trash2 size={13} /> Delete Permanently
                                </button>
                              </div>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                /* ── Active / Completed / Draft Campaigns Table ── */
                <div className="dash-table-wrap">
                  <table className="dash-table">
                    <thead>
                      <tr>
                        <th>Campaign Title &amp; Code</th>
                        {showCampaignManagerCol && <th>Campaign Manager</th>}
                        <th>Status</th>
                        <th>Assigned Stakeholders</th>
                        {portalMode === 'MANAGER' && <th>Feedback</th>}
                        <th>Consultation Window</th>
                        <th style={{ textAlign: 'right' }}>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {localDraftInfo && portalMode === 'MANAGER' && campaignScopeFilter !== 'OTHERS' && (campaignStatusFilter === 'ALL' || campaignStatusFilter === 'DRAFT') && (!campaignSearch.trim() || localDraftInfo.title.toLowerCase().includes(campaignSearch.toLowerCase().trim())) && (
                        <tr style={{ background: 'rgba(194, 65, 12, 0.04)' }}>
                          <td>
                            <div style={{ fontWeight: '700', fontSize: '0.92rem' }}>{localDraftInfo.title}</div>
                            <div style={{ fontSize: '0.74rem', color: 'var(--brand-accent)', marginTop: '0.15rem', fontWeight: 600 }}>
                              Local Auto-Save ({localDraftInfo.questionCount} question{localDraftInfo.questionCount === 1 ? '' : 's'})
                            </div>
                          </td>
                          {showCampaignManagerCol && (
                            <td>
                              <div style={{ fontWeight: '600' }}>
                                {user?.firstName} {user?.lastName}
                              </div>
                            </td>
                          )}
                          <td>
                            <span className="status-pill status-pill--draft">DRAFT</span>
                          </td>
                          <td>
                            <span style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', fontWeight: 600 }}>
                              {localDraftInfo.stakeholderCount} Selected
                            </span>
                          </td>
                          {portalMode === 'MANAGER' && (
                            <td style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Not launched</td>
                          )}
                          <td style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                            <div>Saved locally: {localDraftInfo.savedAt}</div>
                          </td>
                          <td style={{ textAlign: 'right' }}>
                            <div style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center' }}>
                              <button
                                type="button"
                                className="dash-btn-secondary dash-btn-sm"
                                disabled={savingCampaign}
                                onClick={handleCommitLocalDraftToDb}
                                title="Save draft to database"
                              >
                                <CheckCircle2 size={13} /> Save Draft
                              </button>
                              <button
                                type="button"
                                className="dash-btn-primary dash-btn-sm"
                                onClick={() => {
                                  setEditingCampaign(null);
                                  setActiveView('create_campaign');
                                }}
                                title="Resume editing draft"
                              >
                                <Edit3 size={13} /> Resume
                              </button>
                              <button
                                type="button"
                                className="dash-btn-secondary dash-btn-sm"
                                style={{ color: '#ef4444' }}
                                onClick={() => {
                                  try {
                                    localStorage.removeItem('potentpolicy_wizard_draft_new');
                                  } catch {}
                                  setLocalDraftInfo(null);
                                  showToast('In-progress draft discarded.');
                                }}
                                title="Discard local draft"
                              >
                                <Trash2 size={13} /> Discard
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}
                      {displayedCampaigns.map(c => {
                        const isOwner = c.created_by === user?.id;
                        const canEditCampaign = isAdmin || isOwner || Boolean(c.can_edit);

                        return (
                          <tr key={c.id}>
                            <td>
                              <div style={{ fontWeight: '700', fontSize: '0.92rem' }}>{c.title}</div>
                              <div
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  flexWrap: 'wrap',
                                  gap: '0.4rem',
                                  marginTop: '0.18rem',
                                }}
                              >
                                <span
                                  style={{
                                    fontFamily: 'monospace',
                                    fontSize: '0.76rem',
                                    color: 'var(--brand-accent)',
                                  }}
                                >
                                  Code: {c.campaign_code}
                                </span>
                                {isManager && !isOwner && (
                                  <span
                                    style={{
                                      fontSize: '0.68rem',
                                      padding: '0.1rem 0.45rem',
                                      borderRadius: '999px',
                                      fontWeight: 600,
                                      background: c.can_edit ? 'rgba(16, 185, 129, 0.12)' : 'var(--bg-secondary)',
                                      color: c.can_edit ? '#10b981' : 'var(--text-muted)',
                                      border: c.can_edit ? '1px solid rgba(16, 185, 129, 0.3)' : '1px solid var(--border-color)',
                                    }}
                                    title={c.can_edit ? 'Administrator granted you edit access for this peer campaign' : 'Peer consultation — read-only unless Administrator grants edit permission'}
                                  >
                                    {c.can_edit ? 'Edit Access Granted' : 'Read-Only'}
                                  </span>
                                )}
                                {isAdmin && Array.isArray(c.allowed_editors) && c.allowed_editors.length > 0 && (
                                  <span
                                    style={{
                                      fontSize: '0.68rem',
                                      padding: '0.1rem 0.45rem',
                                      borderRadius: '999px',
                                      fontWeight: 600,
                                      background: 'rgba(99, 102, 241, 0.1)',
                                      color: '#6366f1',
                                      border: '1px solid rgba(99, 102, 241, 0.25)',
                                    }}
                                  >
                                    +{c.allowed_editors.length} Peer Editor{c.allowed_editors.length > 1 ? 's' : ''}
                                  </span>
                                )}
                              </div>
                            </td>
                            {showCampaignManagerCol && (
                              <td>
                                <div style={{ fontWeight: '600' }}>
                                  {c.creator_first_name} {c.creator_last_name}
                                </div>
                              </td>
                            )}
                            <td>
                              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '0.25rem' }}>
                                <span className={`status-pill status-pill--${c.status.toLowerCase()}`}>
                                  {c.status}
                                </span>
                                {c.status === 'DRAFT' && c.scheduled_launch && (
                                  <span
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '0.25rem',
                                      fontSize: '0.67rem',
                                      fontWeight: 600,
                                      padding: '0.08rem 0.42rem',
                                      borderRadius: '999px',
                                      background: 'rgba(14, 165, 233, 0.12)',
                                      color: '#0369a1',
                                      border: '1px solid rgba(14, 165, 233, 0.25)',
                                      whiteSpace: 'nowrap',
                                    }}
                                    title="Scheduled launch: activates and dispatches invites automatically at start time"
                                  >
                                    <Clock size={10} /> Scheduled
                                  </span>
                                )}
                              </div>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="dash-btn-secondary dash-btn-sm"
                                onClick={() => openCampaignDetails(c.id)}
                                title={
                                  portalMode === 'ADMIN'
                                    ? 'View assigned stakeholders & aggregate participation metrics'
                                    : 'Inspect assigned stakeholders & invitation status'
                                }
                              >
                                <Users size={13} /> {c.participant_count} Stakeholders
                              </button>
                            </td>
                            {portalMode === 'MANAGER' && (
                              <td>
                                <button
                                  type="button"
                                  className="dash-btn-secondary dash-btn-sm"
                                  onClick={() => openResponsesView(c.id)}
                                >
                                  <Eye size={13} /> {c.response_count} Responses
                                </button>
                              </td>
                            )}
                            <td style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                              {(() => {
                                const renderWindowRow = (label, dt) => (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', whiteSpace: 'nowrap' }}>
                                    <span style={{ fontSize: '0.68rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.03em', color: 'var(--text-muted)', minWidth: '46px' }}>
                                      {label}
                                    </span>
                                    {dt ? (
                                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                                        <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                                          {formatIstDateDisplay(dt)}
                                        </span>
                                        <span
                                          style={{
                                            fontSize: '0.7rem',
                                            color: 'var(--text-muted)',
                                            background: 'var(--bg-secondary)',
                                            border: '1px solid var(--border-color)',
                                            borderRadius: '4px',
                                            padding: '0.05rem 0.35rem',
                                          }}
                                        >
                                          {formatIstTimeDisplay(dt)}
                                        </span>
                                      </span>
                                    ) : (
                                      <span style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>Not set</span>
                                    )}
                                  </div>
                                );

                                const openLabel = c.status === 'DRAFT' ? 'Opens' : 'Opened';
                                const closeLabel = c.status === 'CLOSED' ? 'Closed' : 'Closes';

                                return (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.32rem' }}>
                                    {renderWindowRow(openLabel, c.opening_date)}
                                    {renderWindowRow(closeLabel, c.closing_date)}
                                  </div>
                                );
                              })()}
                            </td>
                            <td style={{ textAlign: 'right', verticalAlign: 'middle' }} className="campaign-actions-cell">
                              {(() => {
                                const deleteBtn = (isAdmin || (isManager && canEditCampaign)) ? (
                                  <button
                                    type="button"
                                    className="dash-btn-secondary dash-btn-sm campaign-action-icon-btn"
                                    onClick={() => openDeleteCampaignModal(c)}
                                    title={
                                      c.status === 'DRAFT'
                                        ? 'Permanently delete draft campaign'
                                        : !isAdmin && c.status === 'OPEN'
                                          ? 'Request Administrator via email to delete this active campaign'
                                          : !isAdmin && c.status === 'CLOSED'
                                            ? 'Request Administrator via email to delete this completed campaign'
                                            : 'Delete Campaign'
                                    }
                                    style={{
                                      color: 'var(--sentiment-negative)',
                                    }}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                ) : null;

                                const manageAccessBtn = isAdmin && activeOrgManagers.length > 1 ? (
                                  <button
                                    type="button"
                                    className="dash-btn-secondary dash-btn-sm"
                                    onClick={() => openPermModal(c)}
                                    title="Manage campaign ownership and peer Campaign Manager edit access"
                                  >
                                    <ShieldCheck size={13} /> Manage Access
                                  </button>
                                ) : null;

                                const analysisBtn = isManager && c.status === 'CLOSED' ? (
                                  <button
                                    type="button"
                                    className="dash-btn-secondary dash-btn-sm"
                                    onClick={() => handleOpenGetAnalysis(c.id)}
                                    title="Run NLP analysis and view consultation insights"
                                  >
                                    <BarChart3 size={13} /> Get Analysis
                                  </button>
                                ) : null;

                                if (c.status === 'DRAFT') {
                                  const openMs = parseIstToMs(c.opening_date, false);
                                  const closeMs = parseIstToMs(c.closing_date, true);
                                  const openDateStr = formatIstDatePart(c.opening_date);
                                  const todayIstStr = getTodayIstDateStr();
                                  const floorMs = getIstMinuteFloorMs();
                                  const hasValidQuestions = c.has_valid_questions !== undefined
                                    ? Boolean(c.has_valid_questions)
                                    : Number(c.question_count || 0) > 0;
                                  const effectiveParticipantCount = Number(c.active_participant_count ?? c.participant_count ?? 0);
                                  const isLaunchReady = Boolean(
                                    c.title && c.title.trim() &&
                                    c.description && c.description.trim() &&
                                    !Number.isNaN(openMs) && !Number.isNaN(closeMs) &&
                                    openDateStr >= todayIstStr &&
                                    closeMs > floorMs && closeMs > openMs &&
                                    effectiveParticipantCount > 0 &&
                                    Number(c.question_count || 0) > 0 &&
                                    hasValidQuestions
                                  );
                                  return (
                                    <div className="campaign-actions-row">
                                      {isManager && canEditCampaign && (
                                        <>
                                          <button
                                            type="button"
                                            className="dash-btn-secondary dash-btn-sm"
                                            onClick={() => openEditCampaign(c)}
                                            title="Edit Draft"
                                          >
                                            <Edit3 size={13} /> Edit
                                          </button>
                                          {c.scheduled_launch ? (
                                            <span
                                              className="dash-btn-secondary dash-btn-sm"
                                              style={{
                                                cursor: 'default',
                                                color: '#0369a1',
                                                borderColor: 'rgba(14, 165, 233, 0.35)',
                                                background: 'rgba(14, 165, 233, 0.08)',
                                              }}
                                              title="Scheduled to activate automatically at opening date & time"
                                            >
                                              <Clock size={12} /> Scheduled
                                            </span>
                                          ) : (
                                            <button
                                              type="button"
                                              className="dash-btn-primary dash-btn-sm"
                                              disabled={!isLaunchReady}
                                              onClick={() => handleOpenCampaign(c.id)}
                                              title={
                                                isLaunchReady
                                                  ? 'Launch campaign and dispatch stakeholder invites'
                                                  : 'Fill all mandatory consultation details (title, description, schedule dates, questions, and stakeholders) and save draft before launching'
                                              }
                                            >
                                              <Send size={12} /> Launch
                                            </button>
                                          )}
                                        </>
                                      )}
                                      {manageAccessBtn}
                                      {deleteBtn}
                                      {!isAdmin && isManager && !canEditCampaign && (
                                        <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Read-Only</span>
                                      )}
                                    </div>
                                  );
                                }

                                if (c.status === 'CLOSED') {
                                  return (
                                    <div className="campaign-actions-row">
                                      {analysisBtn}
                                      {manageAccessBtn}
                                      {(isAdmin || (isManager && canEditCampaign)) && (
                                        <button
                                          type="button"
                                          className="dash-btn-primary dash-btn-sm"
                                          disabled={revertingCampaignId === c.id}
                                          onClick={() => handleRequestRevertToDraft(c)}
                                          title="Restart completed consultation by reverting to Draft"
                                        >
                                          <RotateCcw size={13} /> {revertingCampaignId === c.id ? 'Reverting...' : 'Restart / Revert'}
                                        </button>
                                      )}
                                      {deleteBtn}
                                    </div>
                                  );
                                }

                                // OPEN status
                                return (
                                  <div className="campaign-actions-row">
                                    {isManager && canEditCampaign && (
                                      <>
                                        <button
                                          type="button"
                                          className="dash-btn-secondary dash-btn-sm"
                                          onClick={() => handleResendInvitations(c.id)}
                                          title="Resend invitation emails with participation links to assigned stakeholders"
                                        >
                                          <Send size={12} /> Resend Invites
                                        </button>
                                        <button
                                          type="button"
                                          className="dash-btn-secondary dash-btn-sm"
                                          onClick={() => openEditCampaign(c)}
                                        >
                                          Extend Date
                                        </button>
                                        <button
                                          type="button"
                                          className="dash-btn-primary dash-btn-sm"
                                          onClick={() => handleCloseCampaign(c.id)}
                                        >
                                          Complete
                                        </button>
                                      </>
                                    )}
                                    {manageAccessBtn}
                                    {deleteBtn}
                                    {!isAdmin && isManager && !canEditCampaign && (
                                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Read-Only</span>
                                    )}
                                  </div>
                                );
                              })()}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* ══════════════════════════════════════════════════════════
              VIEW 5: CREATE / EDIT CAMPAIGN WIZARD
             ══════════════════════════════════════════════════════════ */}
          {activeView === 'create_campaign' && (
            <div className="animate-fade-in">
              <CampaignWizard
                key={editingCampaign?.id || 'new'}
                initialData={editingCampaign}
                stakeholders={stakeholders}
                onSaveDraft={handleSaveCampaignDraft}
                onPublish={handlePublishCampaign}
                onCancel={() => {
                  setEditingCampaign(null);
                  setActiveView(portalMode === 'ADMIN' ? 'all_campaigns' : 'my_campaigns');
                  checkLocalDraft();
                }}
                saving={savingCampaign}
                orgName={user?.orgName || 'PotentPolicy Institute'}
                orgId={user?.organisationId || null}
                userId={user?.id || null}
                wizardApiRef={wizardApiRef}
              />
            </div>
          )}

          {/* ══════════════════════════════════════════════════════════
              VIEW 6: ORGANISATION PROFILE & PERSONAL ACCOUNT DETAILS
             ══════════════════════════════════════════════════════════ */}
          {activeView === 'profile' && (
            <div className="animate-fade-in">
              <div className="dash-action-bar">
                <div>
                  <h2 className="dash-title">
                    Organisation Profile Management
                  </h2>
                  <p className="dash-subtitle">
                    View and update your organisation profile, contact channels, location, scale, and department configuration.
                  </p>
                </div>
              </div>

              {isAdmin && (
                <div className="dash-panel" style={{ marginBottom: '1.35rem' }}>
                  <div className="dash-panel__title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                      <span>Organisation Profile Management</span>
                      <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)', fontWeight: '600' }}>
                        Org ID: #{orgProfile?.id || user?.organisationId} · Registered:{' '}
                        {orgProfile?.createdAt
                          ? new Date(orgProfile.createdAt).toLocaleDateString()
                          : 'Active'}
                      </span>
                    </div>
                    {!isEditingOrg && (
                      <button
                        type="button"
                        className="dash-btn-secondary dash-btn-sm"
                        onClick={() => {
                          if (orgProfile) {
                            setOrgForm(buildOrgFormFromProfile(orgProfile));
                          }
                          isEditingOrgRef.current = true;
                          setIsEditingOrg(true);
                        }}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                      >
                        <Edit3 size={13} /> Edit Organisation Profile
                      </button>
                    )}
                  </div>

                  {/* Protected Governance Metadata Bar */}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                      gap: '0.75rem',
                      background: 'var(--bg-secondary)',
                      border: '1px solid var(--border-color)',
                      borderRadius: '10px',
                      padding: '0.85rem 1rem',
                      marginBottom: '1.35rem',
                      fontSize: '0.8rem',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: '0.7rem', fontWeight: '700', textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                        Organisation ID (Protected)
                      </div>
                      <div style={{ fontWeight: '700', marginTop: '0.2rem' }}>
                        ORG-{String(orgProfile?.id || user?.organisationId || 1).padStart(4, '0')}
                      </div>
                    </div>

                    <div>
                      <div style={{ fontSize: '0.7rem', fontWeight: '700', textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                        Confidential Org Code
                      </div>
                      <div style={{ marginTop: '0.2rem' }}>
                        <span className="dash-header__org-code" onClick={handleCopyOrgCode}>
                          {orgProfile?.orgCode || user?.orgCode}
                          {copiedCode ? <Check size={12} /> : <Copy size={12} />}
                        </span>
                      </div>
                    </div>

                    <div>
                      <div style={{ fontSize: '0.7rem', fontWeight: '700', textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                        Registration Date (Protected)
                      </div>
                      <div style={{ fontWeight: '700', marginTop: '0.2rem' }}>
                        {orgProfile?.createdAt
                          ? new Date(orgProfile.createdAt).toLocaleDateString()
                          : 'Verified'}
                      </div>
                    </div>

                    <div>
                      <div style={{ fontSize: '0.7rem', fontWeight: '700', textTransform: 'uppercase', color: 'var(--text-muted)' }}>
                        Account Ownership (Protected)
                      </div>
                      <div style={{ fontWeight: '700', marginTop: '0.2rem', color: 'var(--brand-accent)' }}>
                        {user?.firstName} {user?.lastName} (ADMIN)
                      </div>
                    </div>
                  </div>

                  {!isEditingOrg ? (
                    <div className="dash-profile-display-view">
                      <div className="dash-form-section-title">1. Basic Identity &amp; Logo</div>
                      <div className="dash-profile-display-grid">
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Organisation Name</span>
                          <span className="dash-profile-display-value">{orgProfile?.name || user?.orgName || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Display Name</span>
                          <span className="dash-profile-display-value">{orgProfile?.displayName || user?.displayName || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Organisation Type</span>
                          <span className="dash-profile-display-value">{orgProfile?.orgType || user?.orgType || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Industry / Sector</span>
                          <span className="dash-profile-display-value">{orgProfile?.industry || user?.industry || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Official Website</span>
                          <span className="dash-profile-display-value">
                            {orgProfile?.website ? (
                              <a
                                href={orgProfile.website.startsWith('http') ? orgProfile.website : `https://${orgProfile.website}`}
                                target="_blank"
                                rel="noreferrer"
                                style={{ color: 'var(--brand-accent)', textDecoration: 'underline' }}
                              >
                                {orgProfile.website}
                              </a>
                            ) : (
                              '—'
                            )}
                          </span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Year Established</span>
                          <span className="dash-profile-display-value">{orgProfile?.yearEstablished || user?.yearEstablished || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Organisation Logo</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginTop: '0.2rem' }}>
                            <div className="dash-company-logo" style={{ width: '42px', height: '42px', fontSize: '1rem', borderRadius: '8px' }}>
                              {orgProfile?.logoUrl || user?.logoUrl ? (
                                <img src={orgProfile?.logoUrl || user?.logoUrl} alt="Logo" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                              ) : (
                                getOrgMonogram(orgProfile?.name || user?.orgName)
                              )}
                            </div>
                            <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                              {orgProfile?.logoUrl || user?.logoUrl ? 'Custom Logo Uploaded' : 'System-generated Monogram'}
                            </span>
                          </div>
                        </div>
                        <div className="dash-profile-display-item" style={{ gridColumn: '1 / -1' }}>
                          <span className="dash-profile-display-label">Organisation Description</span>
                          <span className="dash-profile-display-value">{orgProfile?.description || user?.description || '—'}</span>
                        </div>
                      </div>

                      <div className="dash-form-section-title">2. Location, Contact &amp; Domain</div>
                      <div className="dash-profile-display-grid">
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Country</span>
                          <span className="dash-profile-display-value">{orgProfile?.country || user?.country || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">State / Province</span>
                          <span className="dash-profile-display-value">{orgProfile?.state || user?.state || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">City</span>
                          <span className="dash-profile-display-value">{orgProfile?.city || user?.city || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Postal Code</span>
                          <span className="dash-profile-display-value">{orgProfile?.postalCode || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item" style={{ gridColumn: 'span 2' }}>
                          <span className="dash-profile-display-label">Registered Office Address</span>
                          <span className="dash-profile-display-value">{orgProfile?.registeredAddress || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Organisation Domain</span>
                          <span className="dash-profile-display-value">{orgProfile?.domain || user?.domain || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Official Contact Email</span>
                          <span className="dash-profile-display-value">{orgProfile?.contactEmail || user?.email || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Official Contact Number</span>
                          <span className="dash-profile-display-value">{orgProfile?.contactNumber || user?.phone || '—'}</span>
                        </div>
                      </div>

                      <div className="dash-form-section-title">3. Size, Structure &amp; Department Information</div>
                      <div className="dash-profile-display-grid">
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Organisation Size</span>
                          <span className="dash-profile-display-value">{orgProfile?.size || user?.size || '—'}</span>
                        </div>
                        <div className="dash-profile-display-item">
                          <span className="dash-profile-display-label">Estimated Scale / Employees</span>
                          <span className="dash-profile-display-value">{orgProfile?.employeeCount || '—'}</span>
                        </div>
                        {(() => {
                          const configuredPrimary =
                            orgProfile?.primaryDepartments && orgProfile.primaryDepartments.length > 0
                              ? orgProfile.primaryDepartments
                              : orgForm.primaryDepartments && orgForm.primaryDepartments.length > 0
                                ? orgForm.primaryDepartments
                                : [];
                          const primaryCount =
                            configuredPrimary.length > 0
                              ? configuredPrimary.length
                              : (orgProfile?.primaryDepartmentCount || 0);
                          const totalDepts = orgProfile?.departmentCount || 12;
                          return (
                            <>
                              <div className="dash-profile-display-item">
                                <span className="dash-profile-display-label">Department Count</span>
                                <span className="dash-profile-display-value">
                                  {totalDepts} Departments
                                </span>
                              </div>
                              <div className="dash-profile-display-item">
                                <span className="dash-profile-display-label">Governance Structure</span>
                                <span className="dash-profile-display-value">{orgProfile?.organisationStructure || 'Centralised Governance'}</span>
                              </div>
                              <div className="dash-profile-display-item" style={{ gridColumn: '1 / -1' }}>
                                <span className="dash-profile-display-label">
                                  Configured Departments ({primaryCount} of {totalDepts})
                                </span>
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', marginTop: '0.4rem' }}>
                                  {configuredPrimary.length > 0 ? (
                                    configuredPrimary.map(dept => (
                                      <span key={dept} className="dash-company-meta-pill" style={{ background: 'var(--bg-secondary)' }}>
                                        {dept}
                                      </span>
                                    ))
                                  ) : (
                                    <span style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                                      No departments configured yet.
                                    </span>
                                  )}
                                </div>
                              </div>
                            </>
                          );
                        })()}
                      </div>
                    </div>
                  ) : (
                    <form onSubmit={handleSaveOrgProfile}>
                    <div className="dash-form-section-title">1. Basic Identity &amp; Logo</div>
                    <div className="dash-form-grid" style={{ marginBottom: '0.9rem' }}>
                      <div>
                        <label className="dash-label">Organisation Name *</label>
                        <input
                          type="text"
                          required
                          className="dash-input"
                          value={orgForm.name}
                          onChange={e => setOrgForm(p => ({ ...p, name: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Display Name</label>
                        <input
                          type="text"
                          className="dash-input"
                          placeholder="Short display name..."
                          value={orgForm.displayName}
                          onChange={e => setOrgForm(p => ({ ...p, displayName: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Organisation Type *</label>
                        <select
                          className="dash-select"
                          value={orgForm.orgType}
                          onChange={e => setOrgForm(p => ({ ...p, orgType: e.target.value }))}
                        >
                          <option value="Private Company">Private Company</option>
                          <option value="Educational Institution">Educational Institution</option>
                          <option value="Hospital / Clinic">Hospital / Clinic</option>
                          <option value="Bank / Financial Organisation">Bank / Financial Organisation</option>
                          <option value="Non-Governmental Organisation (NGO)">Non-Governmental Organisation (NGO)</option>
                          <option value="Professional Association">Professional Association</option>
                          <option value="Membership Organisation">Membership Organisation</option>
                          <option value="Retail / Service Organisation">Retail / Service Organisation</option>
                          <option value="Other (Private Institution)">Other (Private Institution)</option>
                        </select>
                      </div>
                      <div>
                        <label className="dash-label">Industry / Sector *</label>
                        <select
                          className="dash-select"
                          value={orgForm.industry}
                          onChange={e => setOrgForm(p => ({ ...p, industry: e.target.value }))}
                        >
                          <option value="Information Technology">Information Technology</option>
                          <option value="Education">Education</option>
                          <option value="Healthcare">Healthcare</option>
                          <option value="Finance and Banking">Finance and Banking</option>
                          <option value="Manufacturing">Manufacturing</option>
                          <option value="Retail">Retail</option>
                          <option value="Consulting">Consulting</option>
                          <option value="Telecommunications">Telecommunications</option>
                          <option value="Other">Other</option>
                        </select>
                      </div>
                      <div>
                        <label className="dash-label">Official Website</label>
                        <input
                          type="text"
                          className="dash-input"
                          placeholder="https://example.org"
                          value={orgForm.website}
                          onChange={e => setOrgForm(p => ({ ...p, website: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Year Established</label>
                        <input
                          type="number"
                          className="dash-input"
                          placeholder="e.g. 1998"
                          value={orgForm.yearEstablished}
                          onChange={e => setOrgForm(p => ({ ...p, yearEstablished: e.target.value }))}
                        />
                      </div>
                    </div>

                    <div className="dash-form-grid" style={{ marginBottom: '1rem' }}>
                      <div>
                        <label className="dash-label">Organisation Logo</label>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', marginTop: '0.25rem' }}>
                          <div
                            style={{
                              width: '48px',
                              height: '48px',
                              borderRadius: '10px',
                              border: '1px solid var(--border-color)',
                              background: 'var(--bg-secondary)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              overflow: 'hidden',
                              fontWeight: '800',
                              color: 'var(--brand-accent)',
                            }}
                          >
                            {orgForm.logoUrl ? (
                              <img src={orgForm.logoUrl} alt="Logo" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                            ) : (
                              getOrgMonogram(orgForm.name)
                            )}
                          </div>
                          <label className="dash-btn-secondary dash-btn-sm" style={{ cursor: 'pointer' }}>
                            <Upload size={13} /> Upload New Logo
                            <input
                              type="file"
                              accept="image/*"
                              onChange={handleOrgLogoUpload}
                              style={{ display: 'none' }}
                            />
                          </label>
                          {orgForm.logoUrl && (
                            <button
                              type="button"
                              className="dash-btn-secondary dash-btn-sm"
                              style={{ color: 'var(--sentiment-negative)' }}
                              onClick={() => setOrgForm(p => ({ ...p, logoUrl: '' }))}
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      </div>
                      <div>
                        <label className="dash-label">Organisation Description</label>
                        <textarea
                          rows={2}
                          className="dash-textarea"
                          value={orgForm.description}
                          onChange={e => setOrgForm(p => ({ ...p, description: e.target.value }))}
                        />
                      </div>
                    </div>

                    <div className="dash-form-section-title">2. Location, Contact &amp; Domain</div>
                    <div className="dash-form-grid" style={{ marginBottom: '1rem' }}>
                      <LocationFields
                        country={orgForm.country}
                        state={orgForm.state}
                        city={orgForm.city}
                        postalCode={orgForm.postalCode}
                        onChange={(field, val) => setOrgForm(p => ({ ...p, [field]: val }))}
                        variant="dashboard"
                      />
                      <div>
                        <label className="dash-label">Postal Code</label>
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={10}
                          className="dash-input"
                          placeholder="e.g. 560001"
                          value={orgForm.postalCode}
                          onChange={e =>
                            setOrgForm(p => ({
                              ...p,
                              postalCode: e.target.value.replace(/\D/g, '').slice(0, 10),
                            }))
                          }
                        />
                      </div>
                      <div>
                        <label className="dash-label">Registered Office Address</label>
                        <input
                          type="text"
                          className="dash-input"
                          value={orgForm.registeredAddress}
                          onChange={e => setOrgForm(p => ({ ...p, registeredAddress: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Organisation Domain *</label>
                        <input
                          type="text"
                          required
                          className="dash-input"
                          placeholder="e.g. company.com"
                          value={orgForm.domain}
                          onChange={e => setOrgForm(p => ({ ...p, domain: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Official Contact Email *</label>
                        <input
                          type="email"
                          required
                          className="dash-input"
                          value={orgForm.contactEmail}
                          onChange={e => setOrgForm(p => ({ ...p, contactEmail: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Official Contact Number (10 Digits)</label>
                        <input
                          type="tel"
                          maxLength={10}
                          className="dash-input"
                          placeholder="Enter 10-digit phone number"
                          value={orgForm.contactNumber}
                          onChange={e =>
                            setOrgForm(p => ({
                              ...p,
                              contactNumber: e.target.value.replace(/\D/g, '').slice(0, 10),
                            }))
                          }
                        />
                      </div>
                    </div>

                    <div className="dash-form-section-title">3. Size, Structure &amp; Department Information</div>
                    <div className="dash-form-grid" style={{ marginBottom: '1rem' }}>
                      <div>
                        <label className="dash-label">Organisation Size Category *</label>
                        <select
                          className="dash-select"
                          value={orgForm.size}
                          onChange={e => setOrgForm(p => ({ ...p, size: e.target.value }))}
                        >
                          <option value="Micro (1–10 employees)">Micro: 1–10 employees</option>
                          <option value="Small (11–50 employees)">Small: 11–50 employees</option>
                          <option value="Medium (51–250 employees)">Medium: 51–250 employees</option>
                          <option value="Large (251–1000 employees)">Large: 251–1000 employees</option>
                          <option value="Enterprise (1000+ employees)">Enterprise: More than 1000 employees</option>
                        </select>
                      </div>
                      <div>
                        <label className="dash-label">Approximate Employee / Member Count *</label>
                        <input
                          type="number"
                          min="1"
                          required
                          className="dash-input"
                          value={orgForm.employeeCount}
                          onChange={e => setOrgForm(p => ({ ...p, employeeCount: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Number of Departments *</label>
                        <input
                          type="number"
                          min="1"
                          required
                          className="dash-input"
                          value={orgForm.departmentCount}
                          onChange={e => setOrgForm(p => ({ ...p, departmentCount: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Number of Branches / Locations</label>
                        <input
                          type="number"
                          min="1"
                          className="dash-input"
                          value={orgForm.branchCount}
                          onChange={e => setOrgForm(p => ({ ...p, branchCount: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Organisation Structure</label>
                        <select
                          className="dash-select"
                          value={orgForm.organisationStructure}
                          onChange={e => setOrgForm(p => ({ ...p, organisationStructure: e.target.value }))}
                        >
                          <option value="Centralised">Centralised</option>
                          <option value="Decentralised">Decentralised</option>
                          <option value="Hybrid">Hybrid</option>
                        </select>
                      </div>
                    </div>

                    <div style={{ marginBottom: '1.25rem' }}>
                      <label className="dash-label">
                        Departments{' '}
                        {(() => {
                          const selectedCount = orgForm.primaryDepartments.length;
                          const deptTotal = parseInt(orgForm.departmentCount, 10) || 0;
                          const exceeds = deptTotal > 0 && selectedCount > deptTotal;
                          return (
                            <span
                              style={{
                                fontWeight: 600,
                                fontSize: '0.78rem',
                                color: exceeds ? '#dc2626' : '#16a34a',
                              }}
                            >
                              ({selectedCount}{deptTotal > 0 ? ` of ${deptTotal} total` : ' configured'})
                            </span>
                          );
                        })()}
                      </label>
                      <div className="dash-cohort-chips" style={{ marginTop: '0.35rem' }}>
                        {orgForm.primaryDepartments.map(dept => (
                          <span
                            key={dept}
                            className="dash-cohort-chip"
                            style={{ background: '#23272A', color: '#fff', borderColor: '#23272A' }}
                            onClick={() =>
                              setOrgForm(p => {
                                const next = p.primaryDepartments.filter(d => d !== dept);
                                return {
                                  ...p,
                                  primaryDepartments: next,
                                  primaryDepartmentCount: next.length,
                                };
                              })
                            }
                          >
                            {dept} <X size={11} />
                          </span>
                        ))}
                      </div>
                      <div style={{ display: 'flex', gap: '0.5rem', maxWidth: '460px', marginTop: '0.45rem' }}>
                        <input
                          type="text"
                          className="dash-input"
                          placeholder="Add department(s) (e.g. Supply Chain, Retail Operations)..."
                          value={customOrgDept}
                          onChange={e => setCustomOrgDept(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              const deptTotal = parseInt(orgForm.departmentCount, 10) || 0;
                              const res = appendCustomOrgDepartments(customOrgDept, orgForm.primaryDepartments, deptTotal);
                              if (res.error) {
                                showToast(res.error, 'error');
                              }
                              if (res.addedCount > 0) {
                                setOrgForm(p => ({
                                  ...p,
                                  primaryDepartments: res.nextList,
                                  primaryDepartmentCount: res.nextList.length,
                                }));
                              }
                              if (!res.error) setCustomOrgDept('');
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="dash-btn-secondary dash-btn-sm"
                          onClick={() => {
                            const deptTotal = parseInt(orgForm.departmentCount, 10) || 0;
                            const res = appendCustomOrgDepartments(customOrgDept, orgForm.primaryDepartments, deptTotal);
                            if (res.error) {
                              showToast(res.error, 'error');
                            }
                            if (res.addedCount > 0) {
                              setOrgForm(p => ({
                                ...p,
                                primaryDepartments: res.nextList,
                                primaryDepartmentCount: res.nextList.length,
                              }));
                            }
                            if (!res.error) setCustomOrgDept('');
                          }}
                        >
                          <Plus size={13} /> Add
                        </button>
                      </div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '0.35rem' }}>
                        Tip: You can add single or comma-separated names, then click <strong>Save Organisation Profile</strong> to save changes.
                      </div>
                      {(parseInt(orgForm.departmentCount, 10) || 0) > 0 &&
                        orgForm.primaryDepartments.length > (parseInt(orgForm.departmentCount, 10) || 0) && (
                          <div style={{ color: '#dc2626', fontSize: '0.78rem', fontWeight: 600, marginTop: '0.45rem' }}>
                            Departments ({orgForm.primaryDepartments.length}) must be less than or equal to Number of Departments ({orgForm.departmentCount}).
                          </div>
                        )}
                    </div>

                      <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                        <button type="submit" className="dash-btn-primary" disabled={savingOrgProfile}>
                          {savingOrgProfile ? 'Saving Organisation Profile...' : 'Save Organisation Profile'}
                        </button>
                        <button
                          type="button"
                          className="dash-btn-secondary"
                          onClick={() => {
                            if (orgProfile) {
                              setOrgForm(buildOrgFormFromProfile(orgProfile));
                            }
                            isEditingOrgRef.current = false;
                            setIsEditingOrg(false);
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}

              {/* Note: Institutional Workspace Information removed per specification */}
            </div>
          )}

          {/* ══════════════════════════════════════════════════════════
              VIEW 7: PERSONAL PROFILE (SEPARATE TAB)
             ══════════════════════════════════════════════════════════ */}
          {activeView === 'personal_profile' && (
            <div className="animate-fade-in">
              <div className="dash-action-bar">
                <div>
                  <h2 className="dash-title">Personal Profile</h2>
                  <p className="dash-subtitle">
                    Manage your personal account details, designation, contact channels, and credentials.
                  </p>
                </div>
              </div>

              <div className="dash-panel" style={{ width: '100%', maxWidth: '1120px' }}>
                <div className="dash-panel__title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <span>Personal Account Details</span>
                  {!isEditingPersonal && (
                    <button
                      type="button"
                      className="dash-btn-secondary dash-btn-sm"
                      onClick={() => {
                        if (user) {
                          setProfileForm(buildProfileFormFromUser(user));
                        }
                        isEditingPersonalRef.current = true;
                        setIsEditingPersonal(true);
                      }}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                    >
                      <Edit3 size={13} /> Edit Personal Details
                    </button>
                  )}
                </div>

                {!isEditingPersonal ? (
                  <div className="dash-profile-display-view">
                    <div className="dash-profile-display-grid">
                      <div className="dash-profile-display-item">
                        <span className="dash-profile-display-label">Full Name</span>
                        <span className="dash-profile-display-value">{user?.firstName} {user?.lastName}</span>
                      </div>
                      <div className="dash-profile-display-item">
                        <span className="dash-profile-display-label">Official Email</span>
                        <span className="dash-profile-display-value">{user?.email}</span>
                      </div>
                      <div className="dash-profile-display-item">
                        <span className="dash-profile-display-label">Department</span>
                        <span className="dash-profile-display-value">{user?.department || '—'}</span>
                      </div>
                      <div className="dash-profile-display-item">
                        <span className="dash-profile-display-label">Designation</span>
                        <span className="dash-profile-display-value">{user?.designation || (isAdmin ? 'System Administrator' : 'Campaign Manager')}</span>
                      </div>
                      <div className="dash-profile-display-item">
                        <span className="dash-profile-display-label">Contact Phone</span>
                        <span className="dash-profile-display-value">{user?.phone || '—'}</span>
                      </div>
                      <div className="dash-profile-display-item">
                        <span className="dash-profile-display-label">Account Role</span>
                        <span className="dash-profile-display-value" style={{ color: 'var(--brand-accent)' }}>
                          {isAdmin ? 'Organisation Administrator' : 'Campaign Manager'}
                        </span>
                      </div>
                    </div>
                  </div>
                ) : (
                  <form onSubmit={handleSaveProfile}>
                    <div className="dash-form-grid" style={{ marginBottom: '0.9rem' }}>
                      <div>
                        <label className="dash-label">First Name *</label>
                        <input
                          type="text"
                          required
                          className="dash-input"
                          value={profileForm.firstName}
                          onChange={e => setProfileForm(p => ({ ...p, firstName: e.target.value }))}
                        />
                      </div>
                      <div>
                        <label className="dash-label">Last Name *</label>
                        <input
                          type="text"
                          required
                          className="dash-input"
                          value={profileForm.lastName}
                          onChange={e => setProfileForm(p => ({ ...p, lastName: e.target.value }))}
                        />
                      </div>
                    </div>

                    <div style={{ marginBottom: '0.9rem' }}>
                      <label className="dash-label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.35rem' }}>
                        <span>{isAdmin ? 'Official Email Address *' : 'Official Email Address (Verified)'}</span>
                        {isAdmin && (profileForm.email || '').toLowerCase().trim() !== (user?.email || '').toLowerCase().trim() && (
                          <span style={{ fontSize: '0.72rem', color: 'var(--brand-accent)', fontWeight: 700 }}>
                            Requires OTP verification on new email
                          </span>
                        )}
                      </label>
                      {isAdmin ? (
                        <>
                          <input
                            type="email"
                            required
                            className="dash-input"
                            value={profileForm.email}
                            onChange={e => setProfileForm(p => ({ ...p, email: e.target.value }))}
                            placeholder="admin@domain.com"
                          />
                          <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', display: 'block', marginTop: '0.3rem' }}>
                            If you edit your email address, a 6-digit OTP will be sent to the new address for verification.
                          </span>
                        </>
                      ) : (
                        <input
                          type="email"
                          disabled
                          className="dash-input"
                          value={user?.email || ''}
                          style={{ opacity: 0.7, cursor: 'not-allowed' }}
                        />
                      )}
                    </div>

                    <div className="dash-form-grid" style={{ marginBottom: '0.9rem' }}>
                      <div>
                        <label className="dash-label">Department</label>
                        {configuredDepartments.length > 0 ? (
                          <select
                            className="dash-select"
                            value={
                              resolveCanonicalDepartment(profileForm.department, {
                                primaryDepartments: configuredDepartments,
                              }).canonical
                            }
                            onChange={e => setProfileForm(p => ({ ...p, department: e.target.value }))}
                          >
                            <option value="">Select department</option>
                            {configuredDepartments.map(dept => (
                              <option key={dept} value={dept}>
                                {dept}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            className="dash-input"
                            value={profileForm.department}
                            onChange={e => setProfileForm(p => ({ ...p, department: e.target.value }))}
                          />
                        )}
                      </div>
                      <div>
                        <label className="dash-label">Designation</label>
                        <input
                          type="text"
                          className="dash-input"
                          value={profileForm.designation}
                          onChange={e => setProfileForm(p => ({ ...p, designation: e.target.value }))}
                        />
                      </div>
                    </div>

                    <div style={{ marginBottom: '1.25rem' }}>
                      <label className="dash-label">Contact Phone (10 Digits)</label>
                      <input
                        type="tel"
                        maxLength={10}
                        className="dash-input"
                        placeholder="Enter 10-digit phone number"
                        value={profileForm.phone}
                        onChange={e =>
                          setProfileForm(p => ({
                            ...p,
                            phone: e.target.value.replace(/\D/g, '').slice(0, 10),
                          }))
                        }
                      />
                    </div>

                    <div style={{ display: 'flex', gap: '0.75rem' }}>
                      <button type="submit" className="dash-btn-primary" disabled={savingProfile}>
                        {savingProfile
                          ? 'Processing...'
                          : isAdmin && (profileForm.email || '').toLowerCase().trim() !== (user?.email || '').toLowerCase().trim()
                          ? 'Verify New Email & Update'
                          : 'Update Personal Profile'}
                      </button>
                      <button
                        type="button"
                        className="dash-btn-secondary"
                        onClick={() => {
                          if (user) {
                            setProfileForm(buildProfileFormFromUser(user));
                          }
                          isEditingPersonalRef.current = false;
                          setIsEditingPersonal(false);
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </div>

              <div
                style={{
                  width: '100%',
                  maxWidth: '1120px',
                  marginTop: '1rem',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.75rem',
                  flexWrap: 'wrap',
                }}
              >
                <button
                  type="button"
                  className="dash-btn-primary"
                  onClick={openChangePasswordModal}
                >
                  <Lock size={14} /> Change Password
                </button>
                <button
                  type="button"
                  className="dash-btn-danger"
                  onClick={openDeleteAccountModal}
                >
                  <Trash2 size={14} /> Delete Account
                </button>
              </div>
            </div>
          )}

          {/* ══════════════════════════════════════════════════════════
              VIEW 8: POLICY CONSULTATION ANALYSIS
             ══════════════════════════════════════════════════════════ */}
          {activeView === 'analysis' && (
            <div className="animate-fade-in">
              <CampaignAnalysisSkeleton
                campaigns={campaigns}
                selectedCampaignId={selectedAnalysisCampaignId}
                analysisTrigger={analysisTrigger}
                onAnalysisTriggerConsumed={() => setAnalysisTrigger(null)}
                onSelectCampaign={setSelectedAnalysisCampaignId}
                onNavigateToCampaigns={() => setActiveView('my_campaigns')}
                onAnalysisUpdated={() => refreshAllData(true)}
                onNotify={(msg, type) => showToast(msg, type)}
                orgLogoUrl={orgProfile?.logoUrl || user?.logoUrl || ''}
                orgName={orgProfile?.name || user?.orgName || ''}
              />
            </div>
          )}
        </main>
      </div>

      {/* ══════════════════════════════════════════════════════════════
          MODAL 1: ADD / INVITE CAMPAIGN MANAGER
         ══════════════════════════════════════════════════════════════ */}
      {showInviteManagerModal && (
        <div className="dash-modal-backdrop">
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '520px' }}>
            <div className="dash-modal-header">
              <div>
                <h3 className="dash-modal-title">Add Campaign Manager</h3>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>
                  Role is strictly assigned as <strong>Campaign Manager</strong>. An activation invitation will be sent.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowInviteManagerModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleInviteManager} autoComplete="off">
              <div style={{ marginBottom: '0.9rem' }}>
                <label className="dash-label">Full Name *</label>
                <input
                  type="text"
                  name="manager_full_name"
                  autoComplete="off"
                  required
                  className="dash-input"
                  placeholder="Enter full name"
                  value={inviteManagerForm.fullName}
                  onChange={e => {
                    setInviteManagerForm(p => ({ ...p, fullName: e.target.value }));
                    if (inviteManagerErrors.fullName) setInviteManagerErrors(p => ({ ...p, fullName: '' }));
                  }}
                />
                {inviteManagerErrors.fullName && (
                  <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                    {inviteManagerErrors.fullName}
                  </span>
                )}
              </div>

              <div style={{ marginBottom: '0.9rem' }}>
                <label className="dash-label">Official Email Address *</label>
                <input
                  type="email"
                  name="manager_official_email"
                  autoComplete="off"
                  required
                  className="dash-input"
                  placeholder="user@domain.in"
                  value={inviteManagerForm.email}
                  onChange={e => {
                    setInviteManagerForm(p => ({ ...p, email: e.target.value }));
                    if (inviteManagerErrors.email) setInviteManagerErrors(p => ({ ...p, email: '' }));
                  }}
                />
                {inviteManagerErrors.email && (
                  <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                    {inviteManagerErrors.email}
                  </span>
                )}
              </div>

              <div className="dash-form-grid" style={{ marginBottom: '0.9rem' }}>
                <div>
                  <label className="dash-label">Department *</label>
                  {configuredDepartments.length > 0 ? (
                    <select
                      required
                      className="dash-select"
                      value={
                        resolveCanonicalDepartment(inviteManagerForm.department, {
                          primaryDepartments: configuredDepartments,
                        }).canonical
                      }
                      onChange={e => {
                        setInviteManagerForm(p => ({ ...p, department: e.target.value }));
                        if (inviteManagerErrors.department) setInviteManagerErrors(p => ({ ...p, department: '' }));
                      }}
                    >
                      <option value="">Select department</option>
                      {configuredDepartments.map(dept => (
                        <option key={dept} value={dept}>
                          {dept}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      required
                      className="dash-input"
                      placeholder="Enter department"
                      value={inviteManagerForm.department}
                      onChange={e => {
                        setInviteManagerForm(p => ({ ...p, department: e.target.value }));
                        if (inviteManagerErrors.department) setInviteManagerErrors(p => ({ ...p, department: '' }));
                      }}
                    />
                  )}
                  {inviteManagerErrors.department && (
                    <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                      {inviteManagerErrors.department}
                    </span>
                  )}
                </div>
                <div>
                  <label className="dash-label">Designation *</label>
                  <input
                    type="text"
                    required
                    className="dash-input"
                    placeholder="Enter designation"
                    value={inviteManagerForm.designation}
                    onChange={e => {
                      setInviteManagerForm(p => ({ ...p, designation: e.target.value }));
                      if (inviteManagerErrors.designation) setInviteManagerErrors(p => ({ ...p, designation: '' }));
                    }}
                  />
                  {inviteManagerErrors.designation && (
                    <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                      {inviteManagerErrors.designation}
                    </span>
                  )}
                </div>
              </div>

              <div className="dash-form-grid" style={{ marginBottom: '1.1rem' }}>
                <div>
                  <label className="dash-label">Contact Number * (10 Digits)</label>
                  <input
                    type="tel"
                    required
                    maxLength={10}
                    className="dash-input"
                    placeholder="Enter 10-digit phone number"
                    value={inviteManagerForm.phone}
                    onChange={e => {
                      setInviteManagerForm(p => ({
                        ...p,
                        phone: e.target.value.replace(/\D/g, '').slice(0, 10),
                      }));
                      if (inviteManagerErrors.phone) setInviteManagerErrors(p => ({ ...p, phone: '' }));
                    }}
                  />
                  {inviteManagerErrors.phone && (
                    <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                      {inviteManagerErrors.phone}
                    </span>
                  )}
                </div>
                <div>
                  <label className="dash-label">Assigned System Role</label>
                  <input
                    type="text"
                    disabled
                    className="dash-input"
                    value="Campaign Manager"
                    style={{ opacity: 0.75, fontWeight: '700' }}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  onClick={() => setShowInviteManagerModal(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="dash-btn-primary" disabled={invitingManager}>
                  {invitingManager ? (
                    <>
                      <RotateCw size={14} className="spin" /> Sending Invitation...
                    </>
                  ) : (
                    <>
                      <Send size={14} /> Send Manager Activation Invite
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 1B: CSV & EXCEL BULK IMPORT FOR CAMPAIGN MANAGERS
         ══════════════════════════════════════════════════════════════ */}
      {showBulkManagerCsvModal && (
        <div className="dash-modal-backdrop">
          <div className="dash-modal dash-modal--wide animate-fade-in">
            <div className="dash-modal-header">
              <div>
                <h3 className="dash-modal-title">Bulk Import Campaign Managers</h3>
                <p style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>
                  Upload an Excel (<code>.xlsx</code> / <code>.xls</code>) or <code>.csv</code> spreadsheet, or paste rows below.
                </p>
              </div>
              <button
                type="button"
                onClick={closeBulkManagerCsvModal}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.65rem' }}>
              <label className="dash-btn-primary dash-btn-sm" style={{ cursor: 'pointer' }}>
                <Upload size={14} /> Choose Excel / CSV File
                <input
                  ref={managerFileInputRef}
                  type="file"
                  accept=".csv, .xlsx, .xls, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/vnd.ms-excel, text/csv"
                  onChange={handleManagerCsvFileUpload}
                  style={{ display: 'none' }}
                />
              </label>

              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="dash-btn-secondary dash-btn-sm"
                  onClick={handleDownloadSampleManagerExcel}
                >
                  <Download size={13} /> Template Excel (.xlsx)
                </button>
                <button
                  type="button"
                  className="dash-btn-secondary dash-btn-sm"
                  onClick={handleDownloadSampleManagerCsv}
                >
                  <Download size={13} /> Template CSV
                </button>
              </div>
            </div>

            {managerUploadedFileName && (
              <div style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.45rem',
                marginBottom: '1rem',
                padding: '0.35rem 0.75rem',
                borderRadius: '6px',
                background: managerCsvPreviewRows.some(r => r.isExistingDuplicate) ? 'rgba(245, 158, 11, 0.1)' : 'rgba(34, 197, 94, 0.08)',
                border: managerCsvPreviewRows.some(r => r.isExistingDuplicate) ? '1px solid rgba(245, 158, 11, 0.3)' : '1px solid rgba(34, 197, 94, 0.25)',
                color: managerCsvPreviewRows.some(r => r.isExistingDuplicate) ? '#b45309' : 'var(--sentiment-positive, #15803d)',
                fontSize: '0.8rem',
                fontWeight: '600'
              }}>
                <CheckCircle2 size={14} />
                <span>
                  Loaded File: <strong>{managerUploadedFileName}</strong> ({managerCsvPreviewRows.filter(r => r.isValid).length} new
                  {managerCsvPreviewRows.some(r => r.isExistingDuplicate) ? `, ${managerCsvPreviewRows.filter(r => r.isExistingDuplicate).length} duplicate with existing` : ''}
                  {managerCsvPreviewRows.some(r => !r.isValid && !r.isExistingDuplicate) ? `, ${managerCsvPreviewRows.filter(r => !r.isValid && !r.isExistingDuplicate).length} invalid/repeated` : ''} of {managerCsvPreviewRows.length} rows)
                </span>
              </div>
            )}

            <div style={{ marginBottom: '1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                <label className="dash-label" style={{ marginBottom: 0, fontWeight: 600, fontSize: '0.82rem' }}>
                  Or paste rows directly:
                </label>
                <button
                  type="button"
                  onClick={() => handleManagerCsvTextChange(SAMPLE_MANAGER_CSV_CONTENT)}
                  style={{ background: 'none', border: 'none', color: 'var(--brand-accent)', fontSize: '0.75rem', cursor: 'pointer', textDecoration: 'underline' }}
                >
                  Fill sample rows
                </button>
              </div>
              <textarea
                rows={3}
                className="dash-textarea"
                style={{ fontFamily: 'monospace', fontSize: '0.78rem' }}
                placeholder="Paste spreadsheet rows or CSV data here..."
                value={managerCsvRawText}
                onChange={e => handleManagerCsvTextChange(e.target.value)}
              />
            </div>

            {managerCsvPreviewRows.length > 0 && (
              <div style={{ marginBottom: '1.25rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.45rem' }}>
                  <div style={{ fontSize: '0.82rem', fontWeight: '700' }}>
                    Preview Parsed Managers ({managerCsvPreviewRows.filter(r => r.isValid).length} of {managerCsvPreviewRows.length} valid)
                  </div>
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>
                    All fields mandatory &bull; Contact must be 10 digits
                  </span>
                </div>
                <div className="dash-table-wrap" style={{ maxHeight: '220px', overflowY: 'auto' }}>
                  <table className="dash-table">
                    <thead>
                      <tr>
                        <th>Full Name</th>
                        <th>Official Email</th>
                        <th>Department</th>
                        <th>Designation</th>
                        <th>Contact Number</th>
                        <th>Validation Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {managerCsvPreviewRows.map((r, i) => {
                        const deptAllowed = isDepartmentAllowedForRow(r, orgProfile || user);
                        return (
                          <tr key={i} style={{ background: r.isValid && deptAllowed ? 'transparent' : 'rgba(239, 68, 68, 0.05)' }}>
                            <td style={{ fontWeight: '600' }}>{r.fullName || <span style={{ color: '#ef4444' }}>Missing</span>}</td>
                            <td>{r.email || <span style={{ color: '#ef4444' }}>Missing</span>}</td>
                            <td>
                              {r.department ? (
                                <span style={{ color: deptAllowed ? 'inherit' : '#b91c1c', fontWeight: deptAllowed ? 400 : 600 }}>
                                  {r.department}
                                  {!deptAllowed && (
                                    <span style={{ display: 'block', fontSize: '0.7rem', color: '#dc2626' }}>Not in org list</span>
                                  )}
                                </span>
                              ) : (
                                <span style={{ color: '#ef4444' }}>Missing</span>
                              )}
                            </td>
                            <td>{r.designation || <span style={{ color: '#ef4444' }}>Missing</span>}</td>
                          <td>
                            <span style={{ fontFamily: 'monospace', fontWeight: 600, color: r.isValid ? 'inherit' : '#ef4444' }}>
                              {r.phone || r.contactRaw || 'Missing'}
                            </span>
                          </td>
                          <td>
                            {r.isValid && deptAllowed ? (
                              <span style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '0.25rem',
                                color: '#16a34a',
                                fontSize: '0.75rem',
                                fontWeight: 700,
                                background: 'rgba(34, 197, 94, 0.1)',
                                padding: '0.2rem 0.55rem',
                                borderRadius: '6px'
                              }}>
                                <Check size={11} /> Ready
                              </span>
                            ) : !deptAllowed ? (
                              <span style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '0.25rem',
                                color: '#b45309',
                                fontSize: '0.75rem',
                                fontWeight: 700,
                                background: 'rgba(245, 158, 11, 0.12)',
                                padding: '0.2rem 0.55rem',
                                borderRadius: '6px'
                              }}>
                                <AlertCircle size={11} /> Unmatched Dept
                              </span>
                            ) : (
                              <span style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '0.25rem',
                                color: '#ef4444',
                                fontSize: '0.75rem',
                                fontWeight: 700,
                                background: 'rgba(239, 68, 68, 0.1)',
                                padding: '0.2rem 0.55rem',
                                borderRadius: '6px'
                              }}>
                                <AlertCircle size={11} /> {r.validationError}
                              </span>
                            )}
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {!managerBulkDeptEval.valid && (
              <div
                style={{
                  marginBottom: '0.9rem',
                  padding: '0.85rem 0.95rem',
                  borderRadius: '8px',
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.35)',
                  color: '#b91c1c',
                  fontSize: '0.82rem',
                  fontWeight: 500,
                  lineHeight: 1.5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.55rem' }}>
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '3px' }} />
                  <div style={{ flex: 1 }}>
                    {managerBulkDeptEval.notAllowedText && managerBulkDeptEval.allowedText ? (
                      <>
                        <p style={{ margin: '0 0 0.45rem 0', fontWeight: 600 }}>
                          {eligibleMatchedManagerRows.length > 0
                            ? `Upload blocked for unmatched rows: ${managerBulkDeptEval.notAllowedText} (${eligibleMatchedManagerRows.length} matched record(s) ready to import).`
                            : `Upload blocked: ${managerBulkDeptEval.notAllowedText}`}
                        </p>
                        <p style={{ margin: 0, color: '#991b1b' }}>
                          {managerBulkDeptEval.allowedText}
                        </p>
                      </>
                    ) : (
                      <p style={{ margin: 0, fontWeight: 600 }}>{managerBulkDeptEval.error}</p>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
              <button
                type="button"
                className="dash-btn-secondary"
                onClick={closeBulkManagerCsvModal}
              >
                Cancel
              </button>
              {(() => {
                const matchedNew = eligibleMatchedManagerRows.filter(r => r.isValid);
                const matchedDup = eligibleMatchedManagerRows.filter(r => r.isExistingDuplicate);
                const hasAllowedRows = matchedNew.length + matchedDup.length > 0;
                const blockedWithoutUnknown =
                  !managerBulkDeptEval.valid && (managerBulkDeptEval.unknownDepts?.length || 0) === 0;
                return (
                  <button
                    type="button"
                    className="dash-btn-primary"
                    disabled={!hasAllowedRows || importingManagerCsv || blockedWithoutUnknown}
                    onClick={handleConfirmManagerCsvImport}
                  >
                    {importingManagerCsv ? (
                      <>
                        <RotateCw size={14} className="spin" /> Importing &amp; Dispatching Invites...
                      </>
                    ) : matchedDup.length > 0 ? (
                      `Continue Import (${matchedNew.length} New, ${matchedDup.length} Duplicates)`
                    ) : (
                      `Import & Invite ${matchedNew.length} Manager(s)`
                    )}
                  </button>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 2: EDIT CAMPAIGN MANAGER DETAILS
         ══════════════════════════════════════════════════════════════ */}
      {showEditManagerModal && editingManager && (
        <div className="dash-modal-backdrop">
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '500px' }}>
            <div className="dash-modal-header">
              <h3 className="dash-modal-title">Edit Campaign Manager</h3>
              <button
                type="button"
                onClick={() => setShowEditManagerModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleSaveEditManager}>
              <div style={{ marginBottom: '0.9rem' }}>
                <label className="dash-label">Full Name *</label>
                <input
                  type="text"
                  required
                  className="dash-input"
                  value={editManagerForm.fullName}
                  onChange={e => setEditManagerForm(p => ({ ...p, fullName: e.target.value }))}
                />
              </div>

              <div style={{ marginBottom: '0.9rem' }}>
                <label className="dash-label">Official Email Address *</label>
                <input
                  type="email"
                  required
                  className="dash-input"
                  value={editManagerForm.email}
                  onChange={e => setEditManagerForm(p => ({ ...p, email: e.target.value }))}
                />
              </div>

              <div className="dash-form-grid" style={{ marginBottom: '0.9rem' }}>
                <div>
                  <label className="dash-label">Department *</label>
                  {configuredDepartments.length > 0 ? (
                    <select
                      required
                      className="dash-select"
                      value={
                        resolveCanonicalDepartment(editManagerForm.department, {
                          primaryDepartments: configuredDepartments,
                        }).canonical
                      }
                      onChange={e => setEditManagerForm(p => ({ ...p, department: e.target.value }))}
                    >
                      <option value="">Select department</option>
                      {configuredDepartments.map(dept => (
                        <option key={dept} value={dept}>
                          {dept}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      required
                      className="dash-input"
                      value={editManagerForm.department}
                      onChange={e => setEditManagerForm(p => ({ ...p, department: e.target.value }))}
                    />
                  )}
                </div>
                <div>
                  <label className="dash-label">Designation</label>
                  <input
                    type="text"
                    className="dash-input"
                    value={editManagerForm.designation}
                    onChange={e => setEditManagerForm(p => ({ ...p, designation: e.target.value }))}
                  />
                </div>
              </div>

              <div style={{ marginBottom: '1.25rem' }}>
                <label className="dash-label">Contact Number (10 Digits)</label>
                <input
                  type="tel"
                  maxLength={10}
                  className="dash-input"
                  placeholder="Enter 10-digit phone number"
                  value={editManagerForm.phone}
                  onChange={e =>
                    setEditManagerForm(p => ({
                      ...p,
                      phone: e.target.value.replace(/\D/g, '').slice(0, 10),
                    }))
                  }
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  onClick={() => setShowEditManagerModal(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="dash-btn-primary">
                  Save Manager Details
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 3: ADD / EDIT STAKEHOLDER (CENTRAL DIRECTORY)
         ══════════════════════════════════════════════════════════════ */}
      {showStakeholderModal && (
        <div className="dash-modal-backdrop">
          <div className="dash-modal animate-fade-in">
            <div className="dash-modal-header">
              <div>
                <h3 className="dash-modal-title">
                  {editingStakeholder ? 'Edit Stakeholder Record' : 'Add Stakeholder to Central Directory'}
                </h3>
                <p style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>
                  Stakeholders are maintained as directory records and do not require an application password.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowStakeholderModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleSaveStakeholder}>
              {(() => {
                const isExternalCategory = ['Customer', 'Supplier', 'External Partner', 'Other'].includes(stakeholderForm.category);
                const isCustomerCategory = stakeholderForm.category === 'Customer';
                const registeredDomain = (orgProfile?.domain || user?.domain || '').toLowerCase().trim().replace(/^@/, '');
                return (
                  <>
                    <div className="dash-form-section-title">Stakeholder Classification</div>
                    <div className="dash-form-grid" style={{ marginBottom: '0.85rem' }}>
                      <div>
                        <label className="dash-label">Stakeholder Category *</label>
                        <select
                          className="dash-select"
                          value={stakeholderForm.category}
                          onChange={e => {
                            const cat = e.target.value;
                            setStakeholderForm(p => ({ ...p, category: cat }));
                            if (['Customer', 'Supplier', 'External Partner', 'Other'].includes(cat)) {
                              setStakeholderFormErrors(p => ({
                                ...p,
                                department: null,
                                designation: null,
                                email: null,
                                alternateEmail: null,
                              }));
                            } else {
                              setStakeholderFormErrors(p => ({ ...p, email: null, alternateEmail: null }));
                            }
                          }}
                        >
                          {PRESET_CATEGORIES.map(c => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                          <option value="CUSTOM">+ Type Custom Category...</option>
                        </select>
                      </div>
                      <div>
                        <label className="dash-label">Employee / Stakeholder ID *</label>
                        <input
                          type="text"
                          className="dash-input"
                          placeholder="e.g. EMP-1001"
                          value={stakeholderForm.employeeId}
                          onChange={e => {
                            setStakeholderForm(p => ({ ...p, employeeId: e.target.value }));
                            if (stakeholderFormErrors.employeeId) setStakeholderFormErrors(p => ({ ...p, employeeId: null }));
                          }}
                          style={stakeholderFormErrors.employeeId ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                        />
                        {stakeholderFormErrors.employeeId && (
                          <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                            {stakeholderFormErrors.employeeId}
                          </span>
                        )}
                      </div>
                    </div>

                    {stakeholderForm.category === 'CUSTOM' && (
                      <div style={{ marginBottom: '0.85rem' }}>
                        <label className="dash-label">Custom Stakeholder Category *</label>
                        <input
                          type="text"
                          className="dash-input"
                          placeholder="Enter custom category (e.g. Alumni, Board Member, Legal Counsel)..."
                          value={stakeholderForm.customCategory}
                          onChange={e => {
                            setStakeholderForm(p => ({ ...p, customCategory: e.target.value }));
                            if (stakeholderFormErrors.customCategory) setStakeholderFormErrors(p => ({ ...p, customCategory: null }));
                          }}
                          style={stakeholderFormErrors.customCategory ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                        />
                        {stakeholderFormErrors.customCategory && (
                          <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                            {stakeholderFormErrors.customCategory}
                          </span>
                        )}
                      </div>
                    )}

                    <div className="dash-form-section-title">Personal Information</div>
                    <div className="dash-form-grid">
                      <div>
                        <label className="dash-label">Full Name *</label>
                        <input
                          type="text"
                          className="dash-input"
                          placeholder="Enter full name"
                          value={stakeholderForm.fullName}
                          onChange={e => {
                            setStakeholderForm(p => ({ ...p, fullName: e.target.value }));
                            if (stakeholderFormErrors.fullName) setStakeholderFormErrors(p => ({ ...p, fullName: null }));
                          }}
                          style={stakeholderFormErrors.fullName ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                        />
                        {stakeholderFormErrors.fullName && (
                          <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                            {stakeholderFormErrors.fullName}
                          </span>
                        )}
                      </div>
                      <div>
                        <label className="dash-label">
                          {isCustomerCategory
                            ? 'Official Work Email Address (Optional)'
                            : 'Official Work Email Address *'}
                        </label>
                        <input
                          type="email"
                          className="dash-input"
                          placeholder={
                            isCustomerCategory
                              ? 'e.g. name@company.com (Optional)'
                              : registeredDomain
                                ? `user@${registeredDomain}`
                                : 'user@domain.in'
                          }
                          value={stakeholderForm.email}
                          onChange={e => {
                            setStakeholderForm(p => ({ ...p, email: e.target.value }));
                            if (stakeholderFormErrors.email) setStakeholderFormErrors(p => ({ ...p, email: null }));
                          }}
                          style={stakeholderFormErrors.email ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                        />
                        {stakeholderFormErrors.email ? (
                          <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                            {stakeholderFormErrors.email}
                          </span>
                        ) : registeredDomain && !isExternalCategory ? (
                          <span style={{ color: 'var(--text-muted)', fontSize: '0.72rem', marginTop: '0.25rem', display: 'block' }}>
                            Must use registered domain @{registeredDomain}
                          </span>
                        ) : null}
                      </div>
                      <div>
                        <label className="dash-label">
                          {isCustomerCategory
                            ? stakeholderForm.email?.trim()
                              ? 'Email Address (Optional)'
                              : 'Email Address *'
                            : 'Alternate Email Address (Optional)'}
                        </label>
                        <input
                          type="email"
                          className="dash-input"
                          placeholder={isCustomerCategory ? 'e.g. name@gmail.com' : 'user@example.com'}
                          value={stakeholderForm.alternateEmail}
                          onChange={e => {
                            setStakeholderForm(p => ({ ...p, alternateEmail: e.target.value }));
                            if (stakeholderFormErrors.alternateEmail) setStakeholderFormErrors(p => ({ ...p, alternateEmail: null }));
                          }}
                          style={stakeholderFormErrors.alternateEmail ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                        />
                        {stakeholderFormErrors.alternateEmail && (
                          <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                            {stakeholderFormErrors.alternateEmail}
                          </span>
                        )}
                      </div>
                      <div>
                        <label className="dash-label">Contact Number * (10 Digits)</label>
                        <input
                          type="tel"
                          maxLength={10}
                          className="dash-input"
                          placeholder="Enter 10-digit phone number"
                          value={stakeholderForm.contact}
                          onChange={e => {
                            setStakeholderForm(p => ({
                              ...p,
                              contact: e.target.value.replace(/\D/g, '').slice(0, 10),
                            }));
                            if (stakeholderFormErrors.contact) setStakeholderFormErrors(p => ({ ...p, contact: null }));
                          }}
                          style={stakeholderFormErrors.contact ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                        />
                        {stakeholderFormErrors.contact && (
                          <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                            {stakeholderFormErrors.contact}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="dash-form-section-title">Organisational Information</div>
                    <div className="dash-form-grid">
                      <div>
                        <label className="dash-label">
                          {isExternalCategory ? 'Department (Optional)' : 'Department *'}
                        </label>
                        {configuredDepartments.length > 0 ? (
                          <select
                            className="dash-select"
                            value={
                              resolveCanonicalDepartment(stakeholderForm.department, {
                                primaryDepartments: configuredDepartments,
                              }).canonical
                            }
                            onChange={e => {
                              setStakeholderForm(p => ({ ...p, department: e.target.value }));
                              if (stakeholderFormErrors.department) setStakeholderFormErrors(p => ({ ...p, department: null }));
                            }}
                            style={stakeholderFormErrors.department ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                          >
                            <option value="">Select department</option>
                            {configuredDepartments.map(dept => (
                              <option key={dept} value={dept}>
                                {dept}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            className="dash-input"
                            placeholder={isExternalCategory ? 'e.g. Client Accounts' : 'e.g. Computer Science / HR / Finance'}
                            value={stakeholderForm.department}
                            onChange={e => {
                              setStakeholderForm(p => ({ ...p, department: e.target.value }));
                              if (stakeholderFormErrors.department) setStakeholderFormErrors(p => ({ ...p, department: null }));
                            }}
                            style={stakeholderFormErrors.department ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                          />
                        )}
                        {stakeholderFormErrors.department && (
                          <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                            {stakeholderFormErrors.department}
                          </span>
                        )}
                      </div>
                      <div>
                        <label className="dash-label">
                          {isExternalCategory ? 'Designation (Optional)' : 'Designation *'}
                        </label>
                        <input
                          type="text"
                          className="dash-input"
                          placeholder={isExternalCategory ? 'e.g. Customer / Vendor' : 'e.g. Professor / Senior Analyst'}
                          value={stakeholderForm.designation}
                          onChange={e => {
                            setStakeholderForm(p => ({ ...p, designation: e.target.value }));
                            if (stakeholderFormErrors.designation) setStakeholderFormErrors(p => ({ ...p, designation: null }));
                          }}
                          style={stakeholderFormErrors.designation ? { borderColor: '#ef4444', boxShadow: '0 0 0 1px #ef4444' } : {}}
                        />
                        {stakeholderFormErrors.designation && (
                          <span style={{ color: '#ef4444', fontSize: '0.75rem', marginTop: '0.25rem', display: 'block' }}>
                            {stakeholderFormErrors.designation}
                          </span>
                        )}
                      </div>
                    </div>
                  </>
                );
              })()}

              <div style={{ marginTop: '0.85rem', marginBottom: '1.25rem' }}>
                <label className="dash-label">Additional Notes (Optional)</label>
                <input
                  type="text"
                  className="dash-input"
                  placeholder="Committee membership or notes..."
                  value={stakeholderForm.notes}
                  onChange={e => setStakeholderForm(p => ({ ...p, notes: e.target.value }))}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  disabled={savingStakeholder}
                  onClick={() => setShowStakeholderModal(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="dash-btn-primary" disabled={savingStakeholder}>
                  {savingStakeholder
                    ? editingStakeholder
                      ? 'Updating...'
                      : 'Saving...'
                    : editingStakeholder
                      ? 'Update Stakeholder'
                      : 'Save Stakeholder'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 4: CSV & EXCEL BULK IMPORT FOR STAKEHOLDERS
         ══════════════════════════════════════════════════════════════ */}
      {showBulkCsvModal && (
        <div className="dash-modal-backdrop">
          <div className="dash-modal dash-modal--wide animate-fade-in">
            <div className="dash-modal-header">
              <div>
                <h3 className="dash-modal-title">Bulk Import Stakeholders</h3>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>
                  Upload an Excel (<code>.xlsx</code> / <code>.xls</code>) or <code>.csv</code> spreadsheet, or paste rows below.
                </p>
              </div>
              <button
                type="button"
                onClick={closeBulkCsvModal}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div>
                <label className="dash-btn-primary dash-btn-sm" style={{ cursor: 'pointer' }}>
                  <Upload size={14} /> Choose Excel / CSV File
                  <input
                    ref={stakeholderFileInputRef}
                    type="file"
                    accept=".csv, .xlsx, .xls, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/vnd.ms-excel, text/csv"
                    onChange={handleCsvFileUpload}
                    style={{ display: 'none' }}
                  />
                </label>
              </div>

              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="dash-btn-secondary dash-btn-sm"
                  onClick={handleDownloadSampleExcel}
                >
                  <Download size={13} /> Template Excel (.xlsx)
                </button>
                <button
                  type="button"
                  className="dash-btn-secondary dash-btn-sm"
                  onClick={handleDownloadSampleCsv}
                >
                  <Download size={13} /> Template CSV
                </button>
              </div>
            </div>

            {uploadedFileName && (
              <div style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.45rem',
                marginBottom: '1rem',
                padding: '0.35rem 0.75rem',
                borderRadius: '6px',
                background: csvPreviewRows.some(r => r.isExistingDuplicate) ? 'rgba(245, 158, 11, 0.1)' : 'rgba(34, 197, 94, 0.08)',
                border: csvPreviewRows.some(r => r.isExistingDuplicate) ? '1px solid rgba(245, 158, 11, 0.3)' : '1px solid rgba(34, 197, 94, 0.25)',
                color: csvPreviewRows.some(r => r.isExistingDuplicate) ? '#b45309' : 'var(--sentiment-positive, #15803d)',
                fontSize: '0.8rem',
                fontWeight: '600'
              }}>
                <CheckCircle2 size={14} />
                <span>
                  Loaded File: <strong>{uploadedFileName}</strong> ({csvPreviewRows.filter(r => r.isValid).length} new
                  {csvPreviewRows.some(r => r.isExistingDuplicate) ? `, ${csvPreviewRows.filter(r => r.isExistingDuplicate).length} duplicate with existing` : ''}
                  {csvPreviewRows.some(r => r.isBatchDuplicate) ? `, ${csvPreviewRows.filter(r => r.isBatchDuplicate).length} repeated in file` : ''} of {csvPreviewRows.length} rows)
                </span>
              </div>
            )}

            <div style={{ marginBottom: '1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem' }}>
                <label className="dash-label" style={{ marginBottom: 0, fontWeight: 600, fontSize: '0.82rem' }}>
                  Or paste rows directly:
                </label>
                <button
                  type="button"
                  onClick={() => handleCsvTextChange(SAMPLE_CSV_CONTENT)}
                  style={{ background: 'none', border: 'none', color: 'var(--brand-accent)', fontSize: '0.75rem', cursor: 'pointer', textDecoration: 'underline' }}
                >
                  Fill sample rows
                </button>
              </div>
              <textarea
                rows={3}
                className="dash-textarea"
                style={{ fontFamily: 'monospace', fontSize: '0.78rem' }}
                placeholder="Paste spreadsheet rows or CSV data here..."
                value={csvRawText}
                onChange={e => handleCsvTextChange(e.target.value)}
              />
            </div>

            {csvPreviewRows.length > 0 && (
              <div style={{ marginBottom: '1.25rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.45rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div style={{ fontSize: '0.82rem', fontWeight: '700' }}>
                    Preview Parsed Stakeholders ({csvPreviewRows.filter(r => r.isValid).length} new of {csvPreviewRows.length} rows)
                  </div>
                  {csvPreviewRows.some(r => r.isExistingDuplicate) && (
                    <span style={{ fontSize: '0.75rem', fontWeight: 600, color: '#b45309' }}>
                      {csvPreviewRows.filter(r => r.isExistingDuplicate).length} duplicate(s) match existing directory records — you will be prompted on import.
                    </span>
                  )}
                </div>
                <div className="dash-table-wrap" style={{ maxHeight: '220px', overflowY: 'auto' }}>
                  <table className="dash-table">
                    <thead>
                      <tr>
                        <th>Status</th>
                        <th>Full Name</th>
                        <th>Official Email</th>
                        <th>Department</th>
                        <th>Designation</th>
                        <th>Category</th>
                        <th>Emp ID</th>
                      </tr>
                    </thead>
                    <tbody>
                      {csvPreviewRows.map((r, i) => {
                        const deptAllowed = isDepartmentAllowedForRow(r, orgProfile || user);
                        return (
                          <tr
                            key={i}
                            style={
                              !deptAllowed
                                ? { background: 'rgba(245, 158, 11, 0.08)' }
                                : r.isExistingDuplicate
                                  ? { background: 'rgba(245, 158, 11, 0.06)' }
                                  : r.isBatchDuplicate
                                    ? { opacity: 0.65, background: 'rgba(239, 68, 68, 0.05)' }
                                    : undefined
                            }
                          >
                            <td>
                              {!deptAllowed ? (
                                <span style={{ color: '#b45309', fontWeight: 700, fontSize: '0.72rem', whiteSpace: 'nowrap' }}>
                                  Unmatched Dept
                                </span>
                              ) : r.isValid ? (
                                <span style={{ color: '#16a34a', fontWeight: 700, fontSize: '0.73rem', whiteSpace: 'nowrap' }}>New</span>
                              ) : r.isExistingDuplicate ? (
                                <span style={{ color: '#b45309', fontWeight: 700, fontSize: '0.72rem' }} title={r.duplicateReason}>
                                  Duplicate ({r.duplicateReason.includes('ID') ? 'ID' : 'Email'})
                                </span>
                              ) : (
                                <span style={{ color: '#ef4444', fontWeight: 600, fontSize: '0.72rem' }} title={r.duplicateReason}>
                                  {r.duplicateReason}
                                </span>
                              )}
                            </td>
                            <td style={{ fontWeight: '600' }}>{r.fullName}</td>
                            <td>{r.email}</td>
                            <td>
                              <span style={{ color: deptAllowed ? 'inherit' : '#b91c1c', fontWeight: deptAllowed ? 400 : 600 }}>
                                {r.department}
                                {!deptAllowed && (
                                  <span style={{ display: 'block', fontSize: '0.7rem', color: '#dc2626' }}>Not in org list</span>
                                )}
                              </span>
                            </td>
                            <td>{r.designation}</td>
                            <td>
                              <span className="category-badge">{r.category}</span>
                            </td>
                            <td>{r.employeeId || '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {!stakeholderBulkDeptEval.valid && (
              <div
                style={{
                  marginBottom: '0.9rem',
                  padding: '0.85rem 0.95rem',
                  borderRadius: '8px',
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.35)',
                  color: '#b91c1c',
                  fontSize: '0.82rem',
                  fontWeight: 500,
                  lineHeight: 1.5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.55rem' }}>
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '3px' }} />
                  <div style={{ flex: 1 }}>
                    {stakeholderBulkDeptEval.notAllowedText && stakeholderBulkDeptEval.allowedText ? (
                      <>
                        <p style={{ margin: '0 0 0.45rem 0', fontWeight: 600 }}>
                          {eligibleMatchedStakeholderRows.length > 0
                            ? `Upload blocked for unmatched rows: ${stakeholderBulkDeptEval.notAllowedText} (${eligibleMatchedStakeholderRows.length} matched record(s) ready to import).`
                            : `Upload blocked: ${stakeholderBulkDeptEval.notAllowedText}`}
                        </p>
                        <p style={{ margin: 0, color: '#991b1b' }}>
                          {stakeholderBulkDeptEval.allowedText}
                        </p>
                      </>
                    ) : (
                      <p style={{ margin: 0, fontWeight: 600 }}>{stakeholderBulkDeptEval.error}</p>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
              <button
                type="button"
                className="dash-btn-secondary"
                onClick={closeBulkCsvModal}
              >
                Cancel
              </button>
              {(() => {
                const matchedNew = eligibleMatchedStakeholderRows.filter(r => r.isValid);
                const matchedDup = eligibleMatchedStakeholderRows.filter(r => r.isExistingDuplicate);
                const hasAllowedRows = matchedNew.length + matchedDup.length > 0;
                const blockedWithoutUnknown =
                  !stakeholderBulkDeptEval.valid && (stakeholderBulkDeptEval.unknownDepts?.length || 0) === 0;
                return (
                  <button
                    type="button"
                    className="dash-btn-primary"
                    disabled={!hasAllowedRows || importingCsv || blockedWithoutUnknown}
                    onClick={handleConfirmCsvImport}
                  >
                    {importingCsv ? (
                      <>
                        <RotateCw size={14} className="spin" /> Importing Stakeholders...
                      </>
                    ) : matchedDup.length > 0 ? (
                      `Continue Import (${matchedNew.length} New, ${matchedDup.length} Duplicates)`
                    ) : (
                      `Import ${matchedNew.length} Stakeholder(s)`
                    )}
                  </button>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 5: CAMPAIGN DETAILS & STAKEHOLDER INVITATION STATUS
         ══════════════════════════════════════════════════════════════ */}
      <CampaignDetailsModal
        isOpen={showCampaignDetailsModal}
        onClose={() => {
          setShowCampaignDetailsModal(false);
          setCampaignDetails(null);
        }}
        campaign={campaignDetails?.campaign}
        questions={campaignDetails?.questions || []}
        participants={campaignDetails?.participants || []}
        onEditDraft={c => {
          setShowCampaignDetailsModal(false);
          openEditCampaign(c);
        }}
        onDelete={c => {
          setShowCampaignDetailsModal(false);
          openDeleteCampaignModal(c);
        }}
        onResendInvitations={handleResendInvitations}
        isAdmin={isAdmin}
        canEdit={Boolean(campaignDetails?.canEdit) || isAdmin}
        onViewResponses={openResponsesView}
        onRevertToDraft={c => {
          setShowCampaignDetailsModal(false);
          setRevertingCampaign(c);
          setShowRevertModal(true);
        }}
        onPermanentDelete={c => {
          setShowCampaignDetailsModal(false);
          setPermanentDeleteCampaign(c);
          setShowPermanentDeleteModal(true);
        }}
      />

      {/* ══════════════════════════════════════════════════════════════
          MODAL 6: MANAGE DRAFT PARTICIPANTS (WITH FILTERS & COHORT CHIPS)
         ══════════════════════════════════════════════════════════════ */}
      {showParticipantsModal && managingCampaign && (
        <div className="dash-modal-backdrop">
          <div className="dash-modal dash-modal--wide animate-fade-in">
            <div className="dash-modal-header">
              <div>
                <h3 className="dash-modal-title">Assign Stakeholders to Campaign</h3>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>
                  {managingCampaign.title} — Only active directory stakeholders are selectable.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowParticipantsModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <div className="dash-filter-bar" style={{ marginBottom: '0.75rem' }}>
              <div className="dash-search-box">
                <Search size={14} />
                <input
                  type="text"
                  className="dash-search-input"
                  placeholder="Search active stakeholders by name or email..."
                  value={pickerSearch}
                  onChange={e => setPickerSearch(e.target.value)}
                />
              </div>

              <select
                className="dash-filter-select"
                value={pickerDept}
                onChange={e => setPickerDept(e.target.value)}
              >
                <option value="ALL">All Departments</option>
                {shDepartments.map(d => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>

              <select
                className="dash-filter-select"
                value={pickerCat}
                onChange={e => setPickerCat(e.target.value)}
              >
                <option value="ALL">All Categories</option>
                {shCategories.map(c => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <div className="dash-cohort-chips">
              <button
                type="button"
                className="dash-cohort-chip"
                onClick={() => {
                  const ids = filteredPickerStakeholders.map(s => s.id);
                  setSelectedStakeholderIds(prev => [...new Set([...prev, ...ids])]);
                }}
              >
                + Select Matching Filter ({filteredPickerStakeholders.length})
              </button>
              {shCategories.slice(0, 4).map(cat => (
                <button
                  key={cat}
                  type="button"
                  className="dash-cohort-chip"
                  onClick={() =>
                    applyCohortSelection(
                      setSelectedStakeholderIds,
                      selectedStakeholderIds,
                      s => s.category === cat
                    )
                  }
                >
                  + All {cat}
                </button>
              ))}
              {selectedStakeholderIds.length > 0 && (
                <button
                  type="button"
                  className="dash-cohort-chip"
                  style={{ color: 'var(--sentiment-negative)' }}
                  onClick={() => setSelectedStakeholderIds([])}
                >
                  Clear All
                </button>
              )}
            </div>

            <div className="dash-table-wrap" style={{ maxHeight: '300px', overflowY: 'auto', marginBottom: '1.25rem' }}>
              <table className="dash-table">
                <thead>
                  <tr>
                    <th style={{ width: '36px' }}></th>
                    <th>Stakeholder Name</th>
                    <th>Email</th>
                    <th>Department</th>
                    <th>Designation</th>
                    <th>Category</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredPickerStakeholders.map(s => {
                    const checked = selectedStakeholderIds.includes(s.id);
                    return (
                      <tr
                        key={s.id}
                        onClick={() =>
                          setSelectedStakeholderIds(prev =>
                            prev.includes(s.id) ? prev.filter(id => id !== s.id) : [...prev, s.id]
                          )
                        }
                        style={{
                          cursor: 'pointer',
                          background: checked ? 'rgba(194, 65, 12, 0.06)' : undefined,
                        }}
                      >
                        <td>
                          <input type="checkbox" checked={checked} onChange={() => {}} />
                        </td>
                        <td style={{ fontWeight: '600' }}>
                          {s.first_name} {s.last_name}
                        </td>
                        <td>{s.email}</td>
                        <td>{s.department}</td>
                        <td>{s.designation}</td>
                        <td>
                          <span className="category-badge">{s.category}</span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '0.85rem', fontWeight: '700' }}>
                {selectedStakeholderIds.length} active stakeholder(s) selected
              </span>
              <div style={{ display: 'flex', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  onClick={() => setShowParticipantsModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dash-btn-primary"
                  onClick={handleSaveParticipants}
                >
                  Save Assigned Stakeholders
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 7: EDIT CAMPAIGN
         ══════════════════════════════════════════════════════════════ */}
      {showEditCampaignModal && editingCampaign && (
        <div className="dash-modal-backdrop">
          <div className="dash-modal animate-fade-in">
            <div className="dash-modal-header">
              <h3 className="dash-modal-title">Edit Campaign ({editingCampaign.status})</h3>
              <button
                type="button"
                onClick={() => setShowEditCampaignModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleSaveEditCampaign}>
              {editingCampaign.status === 'OPEN' ? (
                <div style={{ marginBottom: '1.25rem' }}>
                  <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '1rem' }}>
                    This consultation is currently <strong>OPEN</strong>. Title and questions are locked to preserve deliberation integrity, but you may extend the closing schedule.
                  </p>
                  <div style={{ display: 'grid', gridTemplateColumns: '1.15fr 1fr', gap: '0.75rem' }}>
                    <div>
                      <label className="dash-label">Closing Date *</label>
                      <input
                        type="date"
                        required
                        min={getTodayIstDateStr()}
                        className="dash-input"
                        value={campaignForm.closingDate || ''}
                        onChange={e => setCampaignForm(p => ({ ...p, closingDate: e.target.value }))}
                      />
                    </div>
                    <div>
                      <label className="dash-label">Closing Time *</label>
                      <IstTimePicker
                        required
                        minTime={campaignForm.closingDate === getTodayIstDateStr() ? getNowIstTimeStr() : undefined}
                        value={campaignForm.closingTime || ''}
                        onChange={nextVal => setCampaignForm(p => ({ ...p, closingTime: nextVal }))}
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <div style={{ marginBottom: '0.9rem' }}>
                    <label className="dash-label">Campaign Title *</label>
                    <input
                      type="text"
                      required
                      className="dash-input"
                      value={campaignForm.title}
                      onChange={e => setCampaignForm(p => ({ ...p, title: e.target.value }))}
                    />
                  </div>
                  <div style={{ marginBottom: '1rem' }}>
                    <MarkdownEditor
                      label="Description"
                      value={campaignForm.description}
                      onChange={val => setCampaignForm(p => ({ ...p, description: val }))}
                      minHeight="140px"
                      maxHeight="260px"
                    />
                  </div>
                  <div className="dash-form-grid" style={{ marginBottom: '1rem' }}>
                    <div>
                      <label className="dash-label">Opening Date *</label>
                      <input
                        type="date"
                        required
                        className="dash-input"
                        value={campaignForm.openingDate}
                        onChange={e => setCampaignForm(p => ({ ...p, openingDate: e.target.value }))}
                      />
                    </div>
                    <div>
                      <label className="dash-label">Closing Date *</label>
                      <input
                        type="date"
                        required
                        className="dash-input"
                        value={campaignForm.closingDate}
                        onChange={e => setCampaignForm(p => ({ ...p, closingDate: e.target.value }))}
                      />
                    </div>
                  </div>
                </>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  onClick={() => setShowEditCampaignModal(false)}
                >
                  Cancel
                </button>
                <button type="submit" className="dash-btn-primary">
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 8: DELETE CAMPAIGN / REQUEST ACTIVE OR COMPLETED CAMPAIGN DELETION
         ══════════════════════════════════════════════════════════════ */}
      {showDeleteCampaignModal && deletingCampaign && (() => {
        const isDraftStatus = deletingCampaign.status === 'DRAFT';
        const isManagerRequest = !isAdmin && (deletingCampaign.status === 'OPEN' || deletingCampaign.status === 'CLOSED');
        const statusWord = deletingCampaign.status === 'CLOSED' ? 'completed' : 'active';
        return (
        <div className="dash-modal-backdrop">
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '490px', borderLeft: isDraftStatus ? '4px solid #ef4444' : (isManagerRequest ? '4px solid #f59e0b' : undefined) }}>
            <div className="dash-modal-header">
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                {isDraftStatus && <AlertTriangle size={18} color="#ef4444" />}
                {isManagerRequest && <AlertTriangle size={18} color="#f59e0b" />}
                {isDraftStatus
                  ? 'Permanently Delete Draft Campaign'
                  : isManagerRequest
                    ? (deletingCampaign.status === 'CLOSED' ? 'Request Completed Campaign Deletion' : 'Request Active Campaign Deletion')
                    : 'Delete Consultation Campaign'}
              </h3>
              <button
                type="button"
                onClick={() => setShowDeleteCampaignModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleConfirmDeleteCampaign}>
              {isDraftStatus ? (
                <div style={{
                  padding: '0.85rem 1rem',
                  borderRadius: '8px',
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.25)',
                  marginBottom: '1.25rem',
                  fontSize: '0.86rem',
                  color: 'var(--text-primary)',
                  lineHeight: 1.5
                }}>
                  <strong>Warning:</strong> You are about to permanently delete draft campaign{' '}
                  <strong>{deletingCampaign.title}</strong> ({deletingCampaign.campaign_code}). This draft will be permanently removed from the system and will <strong>not</strong> be stored in Deleted Campaign History. This action cannot be undone.
                </div>
              ) : isManagerRequest ? (
                <>
                  <div style={{
                    padding: '0.85rem 1rem',
                    borderRadius: '8px',
                    background: 'rgba(245, 158, 11, 0.08)',
                    border: '1px solid rgba(245, 158, 11, 0.28)',
                    marginBottom: '1rem',
                    fontSize: '0.86rem',
                    color: 'var(--text-primary)',
                    lineHeight: 1.5
                  }}>
                    Only an <strong>Administrator</strong> is able to delete {statusWord} campaigns. Do you want to send a deletion request for{' '}
                    <strong>{deletingCampaign.title}</strong> (<span style={{ fontFamily: 'monospace' }}>{deletingCampaign.campaign_code}</span>) to your Administrator via email?
                  </div>

                  <div style={{ marginBottom: '1.25rem' }}>
                    <label className="dash-label">Reason for Deletion (Optional)</label>
                    <textarea
                      rows={3}
                      className="dash-textarea"
                      placeholder={`Optional: state the reason for requesting deletion of this ${statusWord} campaign...`}
                      value={deletionReason}
                      onChange={e => setDeletionReason(e.target.value)}
                    />
                  </div>
                </>
              ) : (
                <>
                  <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', marginBottom: '1rem' }}>
                    You are archiving &amp; soft-deleting <strong>{deletingCampaign.title}</strong> ({deletingCampaign.campaign_code}). It will be moved to the Deleted Campaign History log.
                  </p>

                  <div style={{ marginBottom: '1.25rem' }}>
                    <label className="dash-label">Reason for Deletion *</label>
                    <input
                      type="text"
                      required
                      className="dash-input"
                      placeholder="e.g. Superseded by revised 2026 policy framework"
                      value={deletionReason}
                      onChange={e => setDeletionReason(e.target.value)}
                    />
                  </div>
                </>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  disabled={sendingDeletionRequest}
                  onClick={() => setShowDeleteCampaignModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="dash-btn-primary"
                  disabled={sendingDeletionRequest}
                  style={isDraftStatus ? { background: '#ef4444', borderColor: '#ef4444' } : undefined}
                >
                  {isDraftStatus
                    ? 'Permanently Delete Draft'
                    : isManagerRequest
                      ? (sendingDeletionRequest ? 'Sending Request...' : 'Send Request to Admin')
                      : 'Confirm Delete'}
                </button>
              </div>
            </form>
          </div>
        </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 4b: BULK IMPORT DUPLICATE ENTRIES CHOICE PROMPT
         ══════════════════════════════════════════════════════════════ */}
      {bulkDupPrompt && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100001 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '520px', borderLeft: '4px solid #f59e0b' }}>
            <div className="dash-modal-header" style={{ marginBottom: '0.85rem', paddingBottom: '0.65rem' }}>
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.1rem' }}>
                <AlertTriangle size={20} color="#f59e0b" /> Duplicate Entries Found
              </h3>
              <button
                type="button"
                onClick={() => setBulkDupPrompt(null)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <div style={{
              padding: '0.85rem 1rem',
              borderRadius: '8px',
              background: 'rgba(245, 158, 11, 0.09)',
              border: '1px solid rgba(245, 158, 11, 0.28)',
              fontSize: '0.86rem',
              color: 'var(--text-primary)',
              lineHeight: 1.55,
              marginBottom: '1rem',
            }}>
              <strong>{bulkDupPrompt.existingDupRows.length}</strong> record(s) in your upload already exist in the{' '}
              {bulkDupPrompt.entity === 'managers' ? 'Campaign Managers' : 'Stakeholder'} directory
              {bulkDupPrompt.newRows.length > 0 && (
                <> alongside <strong>{bulkDupPrompt.newRows.length}</strong> new record(s)</>
              )}
              {bulkDupPrompt.batchDupCount > 0 && (
                <> ({bulkDupPrompt.batchDupCount} repeated row(s) inside the file will be ignored)</>
              )}.
              <div style={{ marginTop: '0.45rem', color: 'var(--text-secondary)' }}>
                Existing records are <strong>not overwritten automatically</strong>. Do you want to overwrite existing entries or only add new data while ignoring duplicates?
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              <button
                type="button"
                className="dash-btn-primary"
                disabled={bulkDupPrompt.newRows.length === 0 || importingCsv || importingManagerCsv}
                onClick={() => {
                  if (bulkDupPrompt.entity === 'managers') {
                    executeManagerBulkImport(bulkDupPrompt.newRows, 'ignore_duplicates');
                  } else {
                    executeStakeholderBulkImport(bulkDupPrompt.newRows, 'ignore_duplicates');
                  }
                }}
              >
                {bulkDupPrompt.newRows.length > 0
                  ? `Only Add ${bulkDupPrompt.newRows.length} New Record(s) (Ignore ${bulkDupPrompt.existingDupRows.length} Duplicates)`
                  : 'No New Non-Duplicate Records to Add'}
              </button>

              <button
                type="button"
                className="dash-btn-secondary"
                disabled={importingCsv || importingManagerCsv}
                style={{ borderColor: '#f59e0b', color: '#b45309', fontWeight: 600 }}
                onClick={() => {
                  const combined = [...bulkDupPrompt.newRows, ...bulkDupPrompt.existingDupRows];
                  if (bulkDupPrompt.entity === 'managers') {
                    executeManagerBulkImport(combined, 'overwrite');
                  } else {
                    executeStakeholderBulkImport(combined, 'overwrite');
                  }
                }}
              >
                Overwrite {bulkDupPrompt.existingDupRows.length} Existing &amp; Add {bulkDupPrompt.newRows.length} New Record(s)
              </button>

              <button
                type="button"
                className="dash-btn-secondary"
                disabled={importingCsv || importingManagerCsv}
                onClick={() => setBulkDupPrompt(null)}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 8c: MANAGE CAMPAIGN ACCESS & OWNERSHIP (ADMIN ONLY)
         ══════════════════════════════════════════════════════════════ */}
      {showPermModal && permCampaign && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100000 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '540px' }}>
            <div className="dash-modal-header">
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <ShieldCheck size={18} style={{ color: 'var(--brand-accent)' }} />
                Manage Campaign Access &amp; Ownership
              </h3>
              <button
                type="button"
                onClick={() => setShowPermModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleSaveCampaignPermissions}>
              <div style={{
                padding: '0.75rem 0.9rem',
                borderRadius: '8px',
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border-color)',
                marginBottom: '1rem',
                fontSize: '0.84rem',
              }}>
                <div><strong>Campaign:</strong> {permCampaign.title} ({permCampaign.campaign_code})</div>
                <div style={{ color: 'var(--text-secondary)', marginTop: '0.2rem' }}>
                  <strong>Current Owner:</strong> {permCampaign.creator_first_name} {permCampaign.creator_last_name}
                </div>
              </div>

              {(permCampaign.status === 'OPEN' || permCampaign.status === 'DRAFT') && (
                <div style={{
                  padding: '0.85rem',
                  borderRadius: '8px',
                  border: '1px solid var(--border-color)',
                  marginBottom: '1rem',
                  background: 'var(--bg-card)',
                }}>
                  <label className="dash-label">Primary Owner (Reassign Consultation)</label>
                  <select
                    className="dash-select"
                    value={accessOwnerId}
                    onChange={e => setAccessOwnerId(e.target.value)}
                  >
                    {activeOrgManagers.map(m => (
                      <option key={m.id} value={m.id}>
                        {m.full_name} {Number(m.id) === permCampaign.created_by ? '(Current Owner)' : `— ${m.department || 'General'}`}
                      </option>
                    ))}
                  </select>

                  {accessOwnerId && parseInt(accessOwnerId, 10) !== permCampaign.created_by && (
                    <div style={{ marginTop: '0.75rem' }}>
                      <label className="dash-label">Handover Reason / Note (Optional)</label>
                      <input
                        type="text"
                        className="dash-input"
                        placeholder="e.g. Handover to another department lead"
                        value={accessReason}
                        onChange={e => setAccessReason(e.target.value)}
                      />
                    </div>
                  )}
                </div>
              )}

              <div style={{ marginBottom: '0.5rem' }}>
                <label className="dash-label" style={{ marginBottom: '0.25rem' }}>
                  Peer Edit Permissions (Authorised Co-Editors)
                </label>
                <div style={{ fontSize: '0.79rem', color: 'var(--text-secondary)', lineHeight: 1.45, marginBottom: '0.6rem' }}>
                  Checked Campaign Managers can edit, assign cohorts, launch, close, or manage responses alongside the owner. Unchecked managers have read-only visibility.
                </div>
              </div>

              <div style={{
                maxHeight: '210px',
                overflowY: 'auto',
                border: '1px solid var(--border-color)',
                borderRadius: '8px',
                padding: '0.5rem',
                marginBottom: '1.25rem',
                display: 'flex',
                flexDirection: 'column',
                gap: '0.35rem',
              }}>
                {(() => {
                  const effectiveOwnerId = accessOwnerId ? parseInt(accessOwnerId, 10) : permCampaign.created_by;
                  const peers = activeOrgManagers.filter(m => Number(m.id) !== effectiveOwnerId);
                  if (peers.length === 0) {
                    return (
                      <div style={{ padding: '1rem', textAlign: 'center', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                        No other active Campaign Managers exist in this organisation.
                      </div>
                    );
                  }
                  return peers.map(m => {
                    const checked = permManagerIds.includes(Number(m.id));
                    return (
                      <label
                        key={m.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.65rem',
                          padding: '0.5rem 0.65rem',
                          borderRadius: '6px',
                          cursor: 'pointer',
                          background: checked ? 'rgba(234, 88, 12, 0.08)' : 'transparent',
                          border: checked ? '1px solid rgba(234, 88, 12, 0.3)' : '1px solid transparent',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleTogglePermManager(m.id)}
                        />
                        <div style={{ flex: 1 }}>
                          <div style={{ fontWeight: 600, fontSize: '0.85rem' }}>{m.full_name}</div>
                          <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                            {m.email} &bull; {m.department || 'General'} ({m.designation || 'Campaign Manager'})
                          </div>
                        </div>
                      </label>
                    );
                  });
                })()}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  onClick={() => setShowPermModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="dash-btn-primary"
                  disabled={savingPerms}
                >
                  {savingPerms ? 'Saving...' : 'Save Access Settings'}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 8b: REVERT CAMPAIGN TO DRAFT / RESTART CONSULTATION
         ══════════════════════════════════════════════════════════════ */}
      {showRevertModal && revertingCampaign && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100000 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '480px' }}>
            <div className="dash-modal-header" style={{ marginBottom: '0.9rem', paddingBottom: '0.65rem' }}>
              <div>
                <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.08rem' }}>
                  <RotateCcw size={18} style={{ color: 'var(--brand-accent)' }} />
                  {revertingCampaign.status === 'CLOSED' ? 'Restart Consultation' : 'Revert Consultation to Draft'}
                </h3>
                <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  {revertingCampaign.title} ({revertingCampaign.campaign_code})
                </span>
              </div>
              <button
                type="button"
                disabled={Boolean(revertingMode)}
                onClick={() => {
                  setShowRevertModal(false);
                  setRevertingCampaign(null);
                }}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <div>
              <div
                style={{
                  background: 'rgba(194, 65, 12, 0.08)',
                  border: '1px solid rgba(194, 65, 12, 0.25)',
                  borderRadius: '8px',
                  padding: '0.95rem 1.05rem',
                  marginBottom: '1.2rem',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '0.7rem',
                }}
              >
                <AlertTriangle size={18} style={{ color: 'var(--brand-accent)', flexShrink: 0, marginTop: '2px' }} />
                <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', lineHeight: '1.5', margin: 0 }}>
                  Analysis has not been run for this consultation yet. Continuing will discard all currently collected responses, and you will not be able to run analysis on these feedbacks in the future because they will not be saved in the system.
                </p>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  disabled={Boolean(revertingMode)}
                  onClick={() => {
                    setShowRevertModal(false);
                    setRevertingCampaign(null);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dash-btn-primary"
                  disabled={Boolean(revertingMode)}
                  onClick={() => handleConfirmRevertToDraft(true)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}
                >
                  <RotateCcw size={14} />
                  {revertingMode ? 'Reverting...' : 'Discard Responses & Revert'}
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 8c: PERMANENTLY DELETE CAMPAIGN FROM DB (ADMINISTRATOR ONLY)
         ══════════════════════════════════════════════════════════════ */}
      {showPermanentDeleteModal && permanentDeleteCampaign && (
        <div className="dash-modal-backdrop">
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '510px' }}>
            <div className="dash-modal-header">
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#ef4444' }}>
                <Trash2 size={18} /> Permanently Delete Campaign
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowPermanentDeleteModal(false);
                  setPermanentDeleteCampaign(null);
                }}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <div>
              <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', marginBottom: '1rem' }}>
                As an Administrator, you are requesting to <strong>permanently purge</strong> campaign <strong>&ldquo;{permanentDeleteCampaign.title}&rdquo;</strong> (<span style={{ fontFamily: 'monospace' }}>{permanentDeleteCampaign.campaign_code}</span>) from the database.
              </p>

              <div
                style={{
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                  borderRadius: '8px',
                  padding: '0.85rem 1rem',
                  fontSize: '0.82rem',
                  color: 'var(--text-primary)',
                  marginBottom: '1.25rem',
                }}
              >
                <strong style={{ color: '#ef4444', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  <AlertTriangle size={15} /> Warning: Irreversible Database Operation
                </strong>
                <ul style={{ paddingLeft: '1.2rem', marginTop: '0.35rem', color: 'var(--text-secondary)', lineHeight: '1.45' }}>
                  <li>This campaign record will be completely removed from the PostgreSQL database.</li>
                  <li>All consultation questions, assigned participants, comments, and stakeholder feedback submissions will be deleted.</li>
                  <li><strong>This action cannot be undone or reverted.</strong></li>
                  <li>Campaign Managers do not possess this administrative privilege.</li>
                </ul>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  disabled={permanentDeleteLoading}
                  onClick={() => {
                    setShowPermanentDeleteModal(false);
                    setPermanentDeleteCampaign(null);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dash-btn-primary"
                  disabled={permanentDeleteLoading}
                  onClick={handleConfirmPermanentDelete}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '0.35rem',
                    background: '#ef4444',
                    borderColor: '#dc2626',
                    color: '#ffffff',
                  }}
                >
                  <Trash2 size={14} />
                  {permanentDeleteLoading ? 'Purging from Database...' : 'Confirm Permanent Deletion'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 9: CAMPAIGN RESPONSES & SENTIMENT MULTI-VIEW
         ══════════════════════════════════════════════════════════════ */}
      {showResponsesModal && createPortal(
        <div className="dash-modal-backdrop">
          <div className="dash-modal dash-modal--extra-wide animate-fade-in" style={{ maxHeight: '92vh', display: 'flex', flexDirection: 'column' }}>
            <div className="dash-modal-header" style={{ flexShrink: 0, marginBottom: '0.85rem' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <h3 className="dash-modal-title">
                    {responsesData?.campaign?.title || 'Submitted Stakeholder Feedback'}
                  </h3>
                  {responsesData?.campaign?.campaignCode && (
                    <span style={{ fontSize: '0.72rem', background: 'var(--brand-accent-light, #fff7ed)', color: 'var(--brand-accent)', padding: '0.15rem 0.5rem', borderRadius: '4px', fontWeight: 700, fontFamily: 'monospace' }}>
                      {responsesData.campaign.campaignCode}
                    </span>
                  )}
                  <span className={`status-badge status-badge--${(responsesData?.campaign?.status || '').toLowerCase()}`}>
                    {responsesData?.campaign?.status}
                  </span>
                </div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
                  Detailed breakdown of qualitative and structured consultation answers submitted by verified stakeholders.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowResponsesModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: '0.25rem' }}
                title="Close modal"
              >
                <X size={20} />
              </button>
            </div>

            {loadingResponses ? (
              <div style={{ textAlign: 'center', padding: '4rem 2rem', color: 'var(--text-muted)' }}>
                <RefreshCw size={24} className="spin" style={{ margin: '0 auto 0.75rem', display: 'block', color: 'var(--brand-accent)' }} />
                Loading consultation responses...
              </div>
            ) : !responsesData || !responsesData.responses || responsesData.responses.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '3.5rem 2rem', color: 'var(--text-muted)' }}>
                <MessageSquare size={36} style={{ margin: '0 auto 0.75rem', opacity: 0.4, display: 'block' }} />
                <h4 style={{ color: 'var(--text-primary)', marginBottom: '0.35rem' }}>No Feedback Recorded Yet</h4>
                <p style={{ fontSize: '0.85rem', maxWidth: '420px', margin: '0 auto' }}>
                  No participants have submitted feedback for this consultation yet. Responses will appear here in real-time as invited stakeholders complete the feedback form.
                </p>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                {/* ── Search & Filter Bar ── */}
                {(() => {
                  const searchLower = responsesSearchText.toLowerCase();
                  const filtered = responsesData.responses.filter(resp =>
                    (resp.questionText || '').toLowerCase().includes(searchLower) ||
                    (resp.text || '').toLowerCase().includes(searchLower) ||
                    (resp.author || '').toLowerCase().includes(searchLower) ||
                    (resp.department || '').toLowerCase().includes(searchLower) ||
                    (resp.designation || '').toLowerCase().includes(searchLower)
                  );

                  const totalResponses = responsesData.pagination?.total ?? responsesData.responses.length;
                  const totalPages = responsesData.pagination?.totalPages || 1;
                  const limitPerPage = responsesData.pagination?.limit || responsesPageSize;
                  const startIdx = totalResponses === 0 ? 0 : (responsesPage - 1) * limitPerPage + 1;
                  const endIdx = Math.min(responsesPage * limitPerPage, totalResponses);

                  const canModifyResponses =
                    isAdmin ||
                    Boolean(responsesData?.campaign?.canEdit) ||
                    responsesData?.campaign?.createdBy === user?.id ||
                    responsesData?.campaign?.created_by === user?.id;

                  // Build compact list of numbered page buttons with ellipses when needed
                  const pageItems = [];
                  if (totalPages <= 7) {
                    for (let p = 1; p <= totalPages; p += 1) pageItems.push(p);
                  } else {
                    const wanted = new Set([1, totalPages, responsesPage - 1, responsesPage, responsesPage + 1]);
                    const sorted = Array.from(wanted).filter(p => p >= 1 && p <= totalPages).sort((a, b) => a - b);
                    sorted.forEach((p, idx) => {
                      if (idx > 0 && p - sorted[idx - 1] > 1) pageItems.push(`ellipsis-${idx}`);
                      pageItems.push(p);
                    });
                  }

                  return (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem', flexShrink: 0 }}>
                        <div style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                          <LayoutDashboard size={15} style={{ color: 'var(--brand-accent)' }} />
                          <span>
                            Showing <strong>{startIdx}&ndash;{endIdx}</strong> of <strong>{totalResponses}</strong> response{totalResponses !== 1 ? 's' : ''}
                            {totalPages > 1 && ` (Page ${responsesPage} of ${totalPages})`}
                            {responsesSearchText.trim() && ` • ${filtered.length} matching on this page`}
                          </span>
                        </div>

                        {/* Search filter, Per-page & Delete All */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                          <div style={{ position: 'relative', minWidth: '220px' }}>
                            <Search size={14} style={{ position: 'absolute', left: '0.65rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                            <input
                              type="text"
                              className="dash-input"
                              placeholder="Filter on this page..."
                              value={responsesSearchText}
                              onChange={e => setResponsesSearchText(e.target.value)}
                              style={{ paddingLeft: '2rem', height: '34px', fontSize: '0.8rem' }}
                            />
                            {responsesSearchText && (
                              <button
                                type="button"
                                onClick={() => setResponsesSearchText('')}
                                style={{ position: 'absolute', right: '0.5rem', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}
                              >
                                <X size={13} />
                              </button>
                            )}
                          </div>

                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                            <span>Rows:</span>
                            <select
                              className="dash-select"
                              value={responsesPageSize}
                              onChange={e => {
                                const nextSize = Number(e.target.value) || 15;
                                setResponsesPageSize(nextSize);
                                openResponsesView(responsesData.campaign.id, 1, nextSize);
                              }}
                              style={{ height: '34px', padding: '0 0.5rem', fontSize: '0.8rem', minWidth: '68px' }}
                            >
                              <option value={10}>10</option>
                              <option value={15}>15</option>
                              <option value={25}>25</option>
                              <option value={50}>50</option>
                            </select>
                          </div>

                          {canModifyResponses && responsesData?.responses?.length > 0 && (
                            <button
                              type="button"
                              className="dash-btn-secondary dash-btn-sm"
                              onClick={() => setShowDeleteAllResponsesModal(true)}
                              style={{
                                color: '#ef4444',
                                borderColor: 'rgba(239, 68, 68, 0.35)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '0.35rem',
                                fontWeight: 600,
                                height: '34px',
                                whiteSpace: 'nowrap'
                              }}
                              title="Delete all responses for this consultation campaign"
                            >
                              <Trash2 size={13} /> Delete All Responses
                            </button>
                          )}
                        </div>
                      </div>

                      {/* ── Tabular View Only ── */}
                      <div style={{ flex: 1, overflowY: 'auto', paddingRight: '0.25rem' }}>
                        {filtered.length === 0 ? (
                          <div style={{ textAlign: 'center', padding: '3rem', color: 'var(--text-muted)' }}>
                            No responses match &ldquo;{responsesSearchText}&rdquo;.
                          </div>
                        ) : (
                          <div className="dash-table-wrap">
                            <table className="dash-table">
                              <thead>
                                <tr>
                                  <th style={{ width: '26%' }}>Question</th>
                                  <th style={{ width: '16%' }}>Stakeholder</th>
                                  <th style={{ width: '16%' }}>Department &amp; Role</th>
                                  <th>Stakeholder Response</th>
                                  <th style={{ width: '12%' }}>Submitted</th>
                                  {canModifyResponses && (
                                    <th style={{ width: '8%', textAlign: 'center' }}>Action</th>
                                  )}
                                </tr>
                              </thead>
                              <tbody>
                                {filtered.map(resp => (
                                  <tr key={resp.id}>
                                    <td style={{ fontWeight: '600', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                                      Q{resp.questionOrder}: {resp.questionText}
                                    </td>
                                    <td style={{ fontWeight: '700', fontSize: '0.82rem', whiteSpace: 'nowrap' }}>
                                      {resp.author}
                                    </td>
                                    <td style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                                      {resp.department} {resp.designation ? `(${resp.designation})` : ''}
                                    </td>
                                    <td style={{ lineHeight: '1.5', fontSize: '0.85rem' }}>{resp.text}</td>
                                    <td style={{ fontSize: '0.78rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                                      {new Date(resp.createdAt).toLocaleDateString()}
                                    </td>
                                    {canModifyResponses && (
                                      <td style={{ textAlign: 'center' }}>
                                        <button
                                          type="button"
                                          className="dash-btn-secondary dash-btn-sm"
                                          onClick={() => setDeletingResponse(resp)}
                                          title="Delete this response"
                                          style={{
                                            color: '#ef4444',
                                            borderColor: 'rgba(239, 68, 68, 0.25)',
                                            padding: '0.2rem 0.4rem',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            justifyContent: 'center'
                                          }}
                                        >
                                          <Trash2 size={13} />
                                        </button>
                                      </td>
                                    )}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}

                        {totalResponses > 0 && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem', marginTop: '1rem', paddingTop: '0.75rem', borderTop: '1px solid var(--border-color)' }}>
                            <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                              Page {responsesPage} of {totalPages} ({totalResponses} total)
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="dash-btn-secondary dash-btn-sm"
                                disabled={responsesPage <= 1}
                                onClick={() => openResponsesView(responsesData.campaign.id, responsesPage - 1, limitPerPage)}
                              >
                                Previous
                              </button>
                              {pageItems.map(item =>
                                typeof item === 'string' ? (
                                  <span key={item} style={{ padding: '0 0.35rem', color: 'var(--text-muted)', fontSize: '0.82rem' }}>
                                    ...
                                  </span>
                                ) : (
                                  <button
                                    key={item}
                                    type="button"
                                    className={item === responsesPage ? 'dash-btn-primary dash-btn-sm' : 'dash-btn-secondary dash-btn-sm'}
                                    onClick={() => {
                                      if (item !== responsesPage) {
                                        openResponsesView(responsesData.campaign.id, item, limitPerPage);
                                      }
                                    }}
                                    style={{ minWidth: '34px', justifyContent: 'center' }}
                                    title={`Go to Page ${item}`}
                                  >
                                    {item}
                                  </button>
                                )
                              )}
                              <button
                                type="button"
                                className="dash-btn-secondary dash-btn-sm"
                                disabled={responsesPage >= totalPages}
                                onClick={() => openResponsesView(responsesData.campaign.id, responsesPage + 1, limitPerPage)}
                              >
                                Next
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </>
                  );
                })()}
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 9b: DELETE SINGLE RESPONSE CONFIRMATION MODAL
         ══════════════════════════════════════════════════════════════ */}
      {deletingResponse && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 110000 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '460px' }}>
            <div className="dash-modal-header" style={{ marginBottom: '0.85rem' }}>
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.05rem', color: '#ef4444' }}>
                <Trash2 size={18} /> Delete Stakeholder Response
              </h3>
              <button
                type="button"
                onClick={() => setDeletingResponse(null)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={18} />
              </button>
            </div>
            <div>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', lineHeight: '1.5', margin: '0 0 0.85rem' }}>
                Are you sure you want to permanently delete this response submitted by <strong>{deletingResponse.author || 'Stakeholder'}</strong> for question <strong>Q{deletingResponse.questionOrder}: {deletingResponse.questionText}</strong>?
              </p>
              <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.75rem', marginBottom: '1.25rem', fontSize: '0.82rem', fontStyle: 'italic', color: 'var(--text-primary)', maxHeight: '120px', overflowY: 'auto' }}>
                &ldquo;{deletingResponse.text}&rdquo;
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  disabled={deletingResponseLoading}
                  onClick={() => setDeletingResponse(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dash-btn-primary"
                  disabled={deletingResponseLoading}
                  onClick={handleConfirmDeleteSingleResponse}
                  style={{ background: '#ef4444', borderColor: '#ef4444', color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                >
                  <Trash2 size={13} />
                  {deletingResponseLoading ? 'Deleting...' : 'Delete Response'}
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 9c: DELETE ALL RESPONSES CONFIRMATION MODAL
         ══════════════════════════════════════════════════════════════ */}
      {showDeleteAllResponsesModal && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 110000 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '480px' }}>
            <div className="dash-modal-header" style={{ marginBottom: '0.85rem' }}>
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.05rem', color: '#ef4444' }}>
                <AlertTriangle size={18} /> Delete All Consultation Responses
              </h3>
              <button
                type="button"
                onClick={() => setShowDeleteAllResponsesModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={18} />
              </button>
            </div>
            <div>
              <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', lineHeight: '1.5', margin: '0 0 0.85rem' }}>
                Are you sure you want to permanently delete <strong>all ({responsesData?.responses?.length || 0}) responses</strong> for <strong>{responsesData?.campaign?.title}</strong>?
              </p>
              <p style={{ fontSize: '0.82rem', color: 'var(--sentiment-negative)', background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.25)', borderRadius: '6px', padding: '0.65rem 0.8rem', margin: '0 0 1.25rem', lineHeight: '1.45' }}>
                This will delete all stakeholder submissions, qualitative comments, and reset participant statuses to PENDING so stakeholders can re-submit if the consultation is restarted. This action cannot be undone.
              </p>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  disabled={deleteAllResponsesLoading}
                  onClick={() => setShowDeleteAllResponsesModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dash-btn-primary"
                  disabled={deleteAllResponsesLoading}
                  onClick={handleConfirmDeleteAllResponses}
                  style={{ background: '#ef4444', borderColor: '#ef4444', color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                >
                  <Trash2 size={13} />
                  {deleteAllResponsesLoading ? 'Deleting All...' : 'Delete All Responses'}
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 10: UNSAVED WIZARD NAVIGATION GUARD MODAL
         ══════════════════════════════════════════════════════════════ */}
      {showNavWarningModal && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100000 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '500px', borderLeft: '4px solid #f97316' }}>
            <div className="dash-modal-header" style={{ marginBottom: '1rem', paddingBottom: '0.65rem' }}>
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.15rem' }}>
                <AlertTriangle size={20} color="#f97316" /> Unsaved Consultation Edits
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowNavWarningModal(false);
                  setPendingNav(null);
                }}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', lineHeight: '1.5', margin: '0 0 1.25rem' }}>
              You are currently editing a consultation campaign questionnaire. If you navigate away now, what would you like to do with your changes?
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
              <button
                type="button"
                className="dash-btn-primary"
                disabled={savingCampaign}
                onClick={async () => {
                  const nav = pendingNav;
                  const payload = wizardApiRef.current?.getDraftPayload?.();
                  if (payload && !payload.title?.trim()) {
                    setShowNavWarningModal(false);
                    setPendingNav(null);
                    wizardApiRef.current?.focusTitleForDraft?.();
                    showToast('Please enter a Campaign Title before saving as Draft.', 'error');
                    return;
                  }
                  if (payload) {
                    setSavingCampaign(true);
                    try {
                      if (editingCampaign) {
                        await api.put(`/campaigns/${editingCampaign.id}`, { ...payload, status: 'DRAFT' });
                        showToast('Campaign draft updated successfully.');
                      } else {
                        await api.post('/campaigns', { ...payload, status: 'DRAFT', publishNow: false });
                        showToast('Campaign saved as Draft.');
                      }
                      try {
                        localStorage.removeItem('potentpolicy_wizard_draft_new');
                        if (editingCampaign?.id) {
                          localStorage.removeItem(`potentpolicy_wizard_draft_edit_${editingCampaign.id}`);
                        }
                        localStorage.removeItem('potentpolicy_campaign_wizard_draft_v1');
                      } catch {}
                      setLocalDraftInfo(null);
                      refreshAllData(true);
                    } catch (err) {
                      setSavingCampaign(false);
                      showToast(err.message || 'Failed to save draft.', 'error');
                      return;
                    } finally {
                      setSavingCampaign(false);
                    }
                  }
                  setShowNavWarningModal(false);
                  setPendingNav(null);
                  if (nav?.action === 'logout') {
                    logout();
                  } else if (nav?.view) {
                    setFilterByManagerId(null);
                    setEditingCampaign(null);
                    setActiveView(nav.view);
                  }
                }}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}
              >
                <CheckCircle2 size={16} /> {savingCampaign ? 'Saving Draft...' : 'Save Draft & Leave'}
              </button>
              <button
                type="button"
                className="dash-btn-secondary"
                onClick={() => {
                  try {
                    localStorage.removeItem('potentpolicy_wizard_draft_new');
                    if (editingCampaign?.id) {
                      localStorage.removeItem(`potentpolicy_wizard_draft_edit_${editingCampaign.id}`);
                    }
                    localStorage.removeItem('potentpolicy_campaign_wizard_draft_v1');
                  } catch {}
                  setLocalDraftInfo(null);
                  const nav = pendingNav;
                  setShowNavWarningModal(false);
                  setPendingNav(null);
                  setEditingCampaign(null);
                  if (nav?.action === 'logout') {
                    logout();
                  } else if (nav?.view) {
                    setFilterByManagerId(null);
                    setActiveView(nav.view);
                  }
                }}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem', color: '#ef4444', borderColor: '#fca5a5' }}
              >
                <Trash2 size={15} /> Discard Changes &amp; Leave
              </button>
              <button
                type="button"
                className="dash-btn-secondary"
                onClick={() => {
                  setShowNavWarningModal(false);
                  setPendingNav(null);
                }}
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}
              >
                Keep Editing Questionnaire
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 11: UNSAVED PROFILE EDIT NAVIGATION GUARD MODAL
         ══════════════════════════════════════════════════════════════ */}
      {profileNavWarning && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100000 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '460px', borderLeft: '4px solid #f97316' }}>
            <div className="dash-modal-header" style={{ marginBottom: '0.85rem', paddingBottom: '0.65rem' }}>
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.1rem' }}>
                <AlertTriangle size={19} color="#f97316" /> Unsaved Profile Changes
              </h3>
              <button
                type="button"
                onClick={() => setProfileNavWarning(null)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
                aria-label="Close"
              >
                <X size={20} />
              </button>
            </div>

            <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', lineHeight: '1.5', margin: '0 0 1.25rem' }}>
              You have unsaved changes in your{' '}
              <strong>
                {profileNavWarning.type === 'org' ? 'Organisation Profile' : 'Personal Profile'}
              </strong>
              . Do you want to discard your changes or continue editing?
            </p>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="dash-btn-secondary"
                onClick={() => setProfileNavWarning(null)}
              >
                Continue
              </button>
              <button
                type="button"
                className="dash-btn-danger"
                onClick={() => {
                  const nav = profileNavWarning;
                  if (nav.type === 'org') {
                    resetOrgEditState();
                  } else {
                    resetPersonalEditState();
                  }
                  setProfileNavWarning(null);
                  if (nav.action === 'logout') {
                    logout();
                  } else if (nav.view) {
                    setFilterByManagerId(null);
                    setEditingCampaign(null);
                    setActiveView(nav.view);
                  }
                }}
              >
                Discard Changes
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          MODAL 9: ADMIN EMAIL CHANGE OTP VERIFICATION MODAL
         ══════════════════════════════════════════════════════════════ */}
      {showEmailOtpModal && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100001 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '460px' }}>
            <div className="dash-modal-header" style={{ marginBottom: '0.85rem', paddingBottom: '0.65rem' }}>
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.1rem' }}>
                <ShieldCheck size={20} color="var(--brand-accent)" /> Verify New Official Email
              </h3>
              <button
                type="button"
                onClick={() => {
                  setShowEmailOtpModal(false);
                  setEmailOtpCode('');
                  setEmailOtpError('');
                }}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', lineHeight: 1.5, marginBottom: '1rem' }}>
              We sent a 6-digit verification code to <strong>{pendingNewEmail}</strong>. Check your PotentMail inbox and enter the OTP below to confirm your new Administrator email.
            </p>

            {emailOtpError && (
              <div style={{
                padding: '0.65rem 0.85rem',
                borderRadius: '8px',
                background: 'rgba(239, 68, 68, 0.1)',
                border: '1px solid rgba(239, 68, 68, 0.25)',
                color: '#ef4444',
                fontSize: '0.82rem',
                marginBottom: '0.9rem',
                display: 'flex',
                alignItems: 'center',
                gap: '0.45rem'
              }}>
                <AlertCircle size={15} />
                <span>{emailOtpError}</span>
              </div>
            )}

            <form onSubmit={handleVerifyEmailChangeOtp}>
              <div style={{ marginBottom: '1rem' }}>
                <label className="dash-label">6-Digit Verification OTP *</label>
                <input
                  type="text"
                  maxLength={6}
                  required
                  autoFocus
                  className="dash-input"
                  placeholder="Enter 6-digit OTP"
                  value={emailOtpCode}
                  onChange={e => {
                    setEmailOtpCode(e.target.value.replace(/\D/g, ''));
                    if (emailOtpError) setEmailOtpError('');
                  }}
                  style={{ fontFamily: 'monospace', fontSize: '1.15rem', letterSpacing: '0.25em', fontWeight: 700, textAlign: 'center' }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem', fontSize: '0.8rem' }}>
                <button
                  type="button"
                  disabled={emailOtpCooldown > 0}
                  onClick={handleResendEmailChangeOtp}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: emailOtpCooldown > 0 ? 'var(--text-muted)' : 'var(--brand-accent)',
                    cursor: emailOtpCooldown > 0 ? 'not-allowed' : 'pointer',
                    fontWeight: 600,
                    padding: 0,
                    textDecoration: emailOtpCooldown > 0 ? 'none' : 'underline'
                  }}
                >
                  {emailOtpCooldown > 0 ? `Resend OTP in ${emailOtpCooldown}s` : 'Resend OTP'}
                </button>
                <span style={{ color: 'var(--text-muted)' }}>Expires in 10 minutes</span>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                <button
                  type="button"
                  className="dash-btn-secondary"
                  onClick={() => {
                    setShowEmailOtpModal(false);
                    setEmailOtpCode('');
                    setEmailOtpError('');
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="dash-btn-primary"
                  disabled={verifyingEmailOtp || emailOtpCode.length !== 6}
                >
                  {verifyingEmailOtp ? 'Verifying...' : 'Verify OTP & Update Email'}
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}
      {/* ══════════════════════════════════════════════════════════════
          MODAL 10: BULK DELETE / DELETE ALL CONFIRMATION MODAL
         ══════════════════════════════════════════════════════════════ */}
      {bulkDeleteConfirm && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100002 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '470px', borderTop: '4px solid #ef4444' }}>
            <div className="dash-modal-header" style={{ marginBottom: '0.85rem', paddingBottom: '0.65rem' }}>
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '1.1rem', color: '#ef4444' }}>
                <AlertTriangle size={20} />
                {bulkDeleteConfirm.mode === 'all'
                  ? bulkDeleteConfirm.step === 'delete'
                    ? `Delete All ${bulkDeleteConfirm.entity === 'stakeholders' ? 'Stakeholders' : 'Campaign Managers'}`
                    : `Deactivate All ${bulkDeleteConfirm.entity === 'stakeholders' ? 'Stakeholders' : 'Campaign Managers'}`
                  : `Delete Selected ${bulkDeleteConfirm.entity === 'stakeholders' ? 'Stakeholders' : 'Campaign Managers'}`}
              </h3>
              <button
                type="button"
                onClick={() => !bulkDeleting && setBulkDeleteConfirm(null)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>

            {bulkDeleteConfirm.mode === 'all' && bulkDeleteConfirm.step !== 'delete' ? (
              <div>
                <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)', lineHeight: 1.55, marginBottom: '0.9rem' }}>
                  Deactivate all{' '}
                  <strong>{bulkDeleteConfirm.count}</strong>{' '}
                  {bulkDeleteConfirm.entity === 'stakeholders' ? 'stakeholder(s)' : 'Campaign Manager(s)'} before proceeding with full deletion?
                </p>
                <div
                  style={{
                    fontSize: '0.79rem',
                    padding: '0.65rem 0.85rem',
                    borderRadius: '8px',
                    background: 'rgba(245, 158, 11, 0.08)',
                    border: '1px solid rgba(245, 158, 11, 0.3)',
                    color: '#92400e',
                    marginBottom: '1.25rem',
                    lineHeight: 1.45,
                  }}
                >
                  Warning: Active{' '}
                  {bulkDeleteConfirm.entity === 'stakeholders' ? 'stakeholders' : 'campaign managers'} will be deactivated first so no active account is removed abruptly. Existing consultation and campaign records remain preserved.
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    disabled={bulkDeleting}
                    onClick={() => setBulkDeleteConfirm(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="dash-btn-primary"
                    disabled={bulkDeleting}
                    onClick={handleDeactivateAllBeforeDelete}
                    style={{ background: '#d97706', borderColor: '#d97706' }}
                  >
                    {bulkDeleting ? (
                      <>
                        <RotateCw size={14} className="spin" /> Deactivating...
                      </>
                    ) : (
                      <>
                        <Power size={14} /> Deactivate All
                      </>
                    )}
                  </button>
                </div>
              </div>
            ) : bulkDeleteConfirm.mode === 'all' && bulkDeleteConfirm.step === 'delete' ? (
              <div>
                {bulkDeleteConfirm.deactivateSuccessMsg && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.5rem',
                      padding: '0.7rem 0.85rem',
                      borderRadius: '8px',
                      background: 'rgba(22, 163, 74, 0.08)',
                      border: '1px solid rgba(22, 163, 74, 0.25)',
                      color: '#15803d',
                      fontSize: '0.84rem',
                      fontWeight: 600,
                      marginBottom: '0.95rem',
                    }}
                  >
                    <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
                    <span>{bulkDeleteConfirm.deactivateSuccessMsg}</span>
                  </div>
                )}
                <p style={{ fontSize: '0.9rem', color: 'var(--text-primary)', fontWeight: 600, lineHeight: 1.5, marginBottom: '1.25rem' }}>
                  Are you sure you want to delete entire{' '}
                  {bulkDeleteConfirm.entity === 'stakeholders' ? 'stakeholder' : 'campaign manager'} data?
                </p>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    disabled={bulkDeleting}
                    onClick={() => setBulkDeleteConfirm(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="dash-btn-primary"
                    disabled={bulkDeleting}
                    onClick={handleConfirmBulkDelete}
                    style={{ background: '#ef4444', borderColor: '#ef4444' }}
                  >
                    {bulkDeleting ? (
                      <>
                        <RotateCw size={14} className="spin" /> Deleting...
                      </>
                    ) : (
                      <>
                        <Trash2 size={14} /> Delete All
                      </>
                    )}
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)', lineHeight: 1.55, marginBottom: '1rem' }}>
                  Are you sure you want to remove{' '}
                  <strong>{bulkDeleteConfirm.count}</strong>{' '}
                  {bulkDeleteConfirm.entity === 'stakeholders' ? 'stakeholder(s)' : 'Campaign Manager(s) / pending invitation(s)'} from the system?
                </p>
                <div style={{
                  fontSize: '0.79rem',
                  padding: '0.65rem 0.85rem',
                  borderRadius: '8px',
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border-color)',
                  color: 'var(--text-muted)',
                  marginBottom: '1.25rem',
                  lineHeight: 1.45
                }}>
                  Records with zero consultation history will be permanently deleted. Any user with past consultation participation or campaigns will be safely deactivated to protect audit integrity.
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.65rem' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    disabled={bulkDeleting}
                    onClick={() => setBulkDeleteConfirm(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="dash-btn-primary"
                    disabled={bulkDeleting}
                    onClick={handleConfirmBulkDelete}
                    style={{ background: '#ef4444', borderColor: '#ef4444' }}
                  >
                    {bulkDeleting ? (
                      <>
                        <RotateCw size={14} className="spin" /> Removing...
                      </>
                    ) : (
                      <>
                        <Trash2 size={14} /> Confirm Removal ({bulkDeleteConfirm.count})
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          CHANGE PASSWORD MODAL (ADMIN & CAMPAIGN MANAGER)
         ══════════════════════════════════════════════════════════════ */}
      {showChangePwdModal && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100003 }}>
          <div className="dash-modal animate-fade-in" style={{ maxWidth: '420px' }}>
            <div className="dash-modal-header" style={{ marginBottom: '1rem', paddingBottom: '0.65rem' }}>
              <h3 className="dash-modal-title" style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '1.05rem' }}>
                <Lock size={17} style={{ color: 'var(--brand-accent)' }} />
                Change Password
              </h3>
              <button
                type="button"
                onClick={() => !changingPwd && setShowChangePwdModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
              >
                <X size={18} />
              </button>
            </div>

            {changePwdSuccess ? (
              <div>
                <div
                  style={{
                    padding: '0.9rem',
                    borderRadius: '8px',
                    background: 'rgba(22, 163, 74, 0.08)',
                    border: '1px solid rgba(22, 163, 74, 0.3)',
                    color: '#15803d',
                    fontSize: '0.88rem',
                    fontWeight: 600,
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                    marginBottom: '1.15rem',
                  }}
                >
                  <CheckCircle2 size={18} />
                  <span>{changePwdSuccess}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="dash-btn-primary"
                    onClick={() => setShowChangePwdModal(false)}
                  >
                    Done
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleSubmitChangePassword}>
                {changePwdError && (
                  <div
                    style={{
                      marginBottom: '0.85rem',
                      padding: '0.6rem 0.75rem',
                      borderRadius: '8px',
                      background: 'rgba(239, 68, 68, 0.08)',
                      border: '1px solid rgba(239, 68, 68, 0.3)',
                      color: '#b91c1c',
                      fontSize: '0.82rem',
                      fontWeight: 600,
                    }}
                  >
                    {changePwdError}
                  </div>
                )}
                <div style={{ marginBottom: '0.85rem' }}>
                  <label className="dash-label">New Password *</label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type={showChangeNewPwd ? 'text' : 'password'}
                      required
                      minLength={8}
                      className="dash-input"
                      placeholder="Minimum 8 chars (A-Z, 0-9, !@#$%^&*)"
                      value={changePwdForm.newPassword}
                      onChange={e => setChangePwdForm(p => ({ ...p, newPassword: e.target.value }))}
                      style={{ paddingRight: '2.4rem' }}
                    />
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={showChangeNewPwd ? 'Hide password' : 'Show password'}
                      onClick={() => setShowChangeNewPwd(v => !v)}
                      style={{
                        position: 'absolute',
                        right: '0.6rem',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'none',
                        border: 'none',
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                      }}
                    >
                      {showChangeNewPwd ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                </div>
                <div style={{ marginBottom: '1.15rem' }}>
                  <label className="dash-label">Confirm Password *</label>
                  <div style={{ position: 'relative' }}>
                    <input
                      type={showChangeConfirmPwd ? 'text' : 'password'}
                      required
                      minLength={8}
                      className="dash-input"
                      placeholder="Re-enter new password"
                      value={changePwdForm.confirmPassword}
                      onChange={e => setChangePwdForm(p => ({ ...p, confirmPassword: e.target.value }))}
                      style={{ paddingRight: '2.4rem' }}
                    />
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={showChangeConfirmPwd ? 'Hide confirm password' : 'Show confirm password'}
                      onClick={() => setShowChangeConfirmPwd(v => !v)}
                      style={{
                        position: 'absolute',
                        right: '0.6rem',
                        top: '50%',
                        transform: 'translateY(-50%)',
                        background: 'none',
                        border: 'none',
                        color: 'var(--text-secondary)',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                      }}
                    >
                      {showChangeConfirmPwd ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    disabled={changingPwd}
                    onClick={() => setShowChangePwdModal(false)}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="dash-btn-primary" disabled={changingPwd}>
                    {changingPwd ? 'Saving...' : 'Confirm'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* ══════════════════════════════════════════════════════════════
          DELETE ACCOUNT MODAL (ADMIN 3 OPTIONS & CAMPAIGN MANAGER 1-CLICK)
         ══════════════════════════════════════════════════════════════ */}
      {showDeleteAccountModal && createPortal(
        <div className="dash-modal-backdrop" style={{ zIndex: 100004 }}>
          <div
            className="dash-modal animate-fade-in"
            style={{
              maxWidth: '480px',
              fontFamily: "'Inter', sans-serif",
              borderTop: transferSuccessState ? '4px solid #16a34a' : '4px solid #dc2626',
            }}
          >
            <div className="dash-modal-header" style={{ marginBottom: '0.9rem', paddingBottom: '0.65rem' }}>
              <h3
                className="dash-modal-title"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                  fontSize: '1.05rem',
                  color: transferSuccessState ? '#15803d' : '#dc2626',
                }}
              >
                {transferSuccessState ? <CheckCircle2 size={18} /> : <Trash2 size={17} />}
                {transferSuccessState ? 'Ownership Transferred' : 'Delete Account'}
              </h3>
              {logoutCountdown === null && (
                <button
                  type="button"
                  onClick={closeDeleteAccountModal}
                  style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer' }}
                >
                  <X size={18} />
                </button>
              )}
            </div>

            {deleteAccountError && (
              <div
                style={{
                  marginBottom: '0.85rem',
                  padding: '0.65rem 0.8rem',
                  borderRadius: '8px',
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.3)',
                  color: '#b91c1c',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                }}
              >
                {deleteAccountError}
              </div>
            )}

            {!isAdmin ? (
              /* Campaign Manager: clean 1-click delete */
              <div>
                <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)', marginBottom: '1.25rem', lineHeight: 1.5 }}>
                  We&apos;re sorry to see you go 😔 Delete your Campaign Manager account? Your administrator will be notified by email and all organisation data will remain intact.
                </p>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    disabled={deleteAccountLoading}
                    onClick={closeDeleteAccountModal}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="dash-btn-primary"
                    disabled={deleteAccountLoading}
                    onClick={handleDeleteManagerAccount}
                    style={{ background: '#dc2626', borderColor: '#dc2626' }}
                  >
                    {deleteAccountLoading ? 'Deleting...' : 'Delete Account'}
                  </button>
                </div>
              </div>
            ) : transferSuccessState ? (
              /* Admin Transfer Confirmation + 5s Logout Countdown */
              <div>
                <div
                  style={{
                    padding: '0.85rem',
                    borderRadius: '8px',
                    background: 'rgba(22, 163, 74, 0.08)',
                    border: '1px solid rgba(22, 163, 74, 0.25)',
                    color: '#15803d',
                    fontSize: '0.9rem',
                    fontWeight: 700,
                    marginBottom: '0.85rem',
                  }}
                >
                  {transferSuccessState.message}
                </div>
                <p style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', marginBottom: '0.9rem', lineHeight: 1.45 }}>
                  Confirmation emails sent to both accounts and recorded in Recent Activity.
                </p>
                <div
                  style={{
                    padding: '0.75rem 0.9rem',
                    borderRadius: '8px',
                    background: 'var(--bg-secondary)',
                    border: '1px solid var(--border-color)',
                    fontSize: '0.86rem',
                    fontWeight: 600,
                    color: 'var(--text-primary)',
                    textAlign: 'center',
                  }}
                >
                  You are about to logout in {logoutCountdown} second{logoutCountdown === 1 ? '' : 's'}...
                </div>
              </div>
            ) : deleteAccountMode === null ? (
              /* Admin Option Chooser (3 clean options) */
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                <p style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', marginBottom: '0.2rem', lineHeight: 1.45 }}>
                  We&apos;re sorry to see you leave PotentPolicy 😔 Choose how you&apos;d like to proceed:
                </p>
                <button
                  type="button"
                  className="dash-delete-option-btn"
                  onClick={() => {
                    setDeleteAccountError('');
                    setDeleteAccountMode('transfer_manager');
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.88rem', color: 'var(--text-primary)' }}>
                      Transfer ownership to Campaign Manager
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                      Make a manager Administrator, preserve all data, and delete your account.
                    </div>
                  </div>
                  <ArrowRight size={16} className="dash-delete-option-btn__arrow" />
                </button>

                <button
                  type="button"
                  className="dash-delete-option-btn"
                  onClick={() => {
                    setDeleteAccountError('');
                    setDeleteAccountMode('new_admin');
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.88rem', color: 'var(--text-primary)' }}>
                      Add new Organisation Administrator
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                      Assign a new admin (verified via email link, Org Code &amp; OTP) and delete your account.
                    </div>
                  </div>
                  <ArrowRight size={16} className="dash-delete-option-btn__arrow" />
                </button>

                <button
                  type="button"
                  className="dash-delete-option-btn"
                  onClick={() => {
                    setDeleteAccountError('');
                    setDeleteAccountMode('delete_org');
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '0.88rem', color: 'var(--text-primary)' }}>
                      Delete account along with organisation
                    </div>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                      Permanently remove your account and the entire organisation workspace.
                    </div>
                  </div>
                  <ArrowRight size={16} className="dash-delete-option-btn__arrow" />
                </button>
              </div>
            ) : deleteAccountMode === 'transfer_manager' ? (
              /* Option 1: Select Campaign Manager */
              (() => {
                const eligibleManagers = managers.filter(
                  m => !m.isPendingInvite && m.id && m.status === 'active'
                );
                return (
                  <form onSubmit={handleTransferToManager}>
                    <div style={{ marginBottom: '1.15rem' }}>
                      <label className="dash-label">Select Campaign Manager *</label>
                      {eligibleManagers.length === 0 ? (
                        <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)', padding: '0.6rem 0' }}>
                          No active Campaign Managers found in your organisation.
                        </div>
                      ) : (
                        <select
                          required
                          className="dash-select"
                          value={transferManagerId}
                          onChange={e => setTransferManagerId(e.target.value)}
                        >
                          <option value="">Choose a Campaign Manager...</option>
                          {eligibleManagers.map(m => (
                            <option key={m.id} value={m.id}>
                              {`${m.first_name || ''} ${m.last_name || ''}`.trim()} ({m.email})
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem' }}>
                      <button
                        type="button"
                        className="dash-btn-secondary"
                        disabled={deleteAccountLoading}
                        onClick={() => {
                          setDeleteAccountError('');
                          setDeleteAccountMode(null);
                        }}
                      >
                        Back
                      </button>
                      <button
                        type="submit"
                        className="dash-btn-primary"
                        disabled={deleteAccountLoading || eligibleManagers.length === 0 || !transferManagerId}
                        style={{ background: '#dc2626', borderColor: '#dc2626' }}
                      >
                        {deleteAccountLoading ? 'Transferring...' : 'Transfer & Delete Account'}
                      </button>
                    </div>
                  </form>
                );
              })()
            ) : deleteAccountMode === 'new_admin' ? (
              /* Option 2: New Admin Personal Details + Org Code + OTP */
              <form onSubmit={handleCreateAndTransferAdmin}>
                <div className="dash-form-grid" style={{ marginBottom: '0.75rem' }}>
                  <div>
                    <label className="dash-label">First Name *</label>
                    <input
                      type="text"
                      required
                      className="dash-input"
                      value={newAdminForm.firstName}
                      onChange={e => setNewAdminForm(p => ({ ...p, firstName: e.target.value }))}
                    />
                  </div>
                  <div>
                    <label className="dash-label">Last Name *</label>
                    <input
                      type="text"
                      required
                      className="dash-input"
                      value={newAdminForm.lastName}
                      onChange={e => setNewAdminForm(p => ({ ...p, lastName: e.target.value }))}
                    />
                  </div>
                  <div>
                    <label className="dash-label">Official Email *</label>
                    <input
                      type="email"
                      required
                      className="dash-input"
                      placeholder={
                        orgProfile?.domain || user?.domain
                          ? `user@${orgProfile?.domain || user?.domain}`
                          : 'user@company.com'
                      }
                      value={newAdminForm.email}
                      onChange={e => {
                        setNewAdminForm(p => ({ ...p, email: e.target.value }));
                        if (deleteAccountError) setDeleteAccountError('');
                      }}
                    />
                  </div>
                  <div>
                    <label className="dash-label">Contact Phone (10 Digits)</label>
                    <input
                      type="tel"
                      maxLength={10}
                      className="dash-input"
                      placeholder="Enter 10-digit phone number"
                      value={newAdminForm.phone}
                      onChange={e =>
                        setNewAdminForm(p => ({
                          ...p,
                          phone: e.target.value.replace(/\D/g, '').slice(0, 10),
                        }))
                      }
                    />
                  </div>
                  <div>
                    <label className="dash-label">Department *</label>
                    {configuredDepartments.length > 0 ? (
                      <select
                        required
                        className="dash-select"
                        value={
                          resolveCanonicalDepartment(newAdminForm.department, {
                            primaryDepartments: configuredDepartments,
                          }).canonical
                        }
                        onChange={e => {
                          setNewAdminForm(p => ({ ...p, department: e.target.value }));
                          if (deleteAccountError) setDeleteAccountError('');
                        }}
                      >
                        <option value="">Select department</option>
                        {configuredDepartments.map(dept => (
                          <option key={dept} value={dept}>
                            {dept}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        required
                        className="dash-input"
                        placeholder="Enter department"
                        value={newAdminForm.department}
                        onChange={e => setNewAdminForm(p => ({ ...p, department: e.target.value }))}
                      />
                    )}
                  </div>
                  <div>
                    <label className="dash-label">Designation</label>
                    <input
                      type="text"
                      className="dash-input"
                      placeholder="Organisation Administrator"
                      value={newAdminForm.designation}
                      onChange={e => setNewAdminForm(p => ({ ...p, designation: e.target.value }))}
                    />
                  </div>
                </div>

                <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '1.1rem', lineHeight: 1.45 }}>
                  A verification link and 6-digit OTP (valid 24 hours) will be sent to this email. Your account will stay active until they verify via Organisation Code and OTP.
                </p>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    disabled={deleteAccountLoading}
                    onClick={() => {
                      setDeleteAccountError('');
                      setDeleteAccountMode(null);
                    }}
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    className="dash-btn-primary"
                    disabled={deleteAccountLoading}
                    style={{ background: '#dc2626', borderColor: '#dc2626' }}
                  >
                    {deleteAccountLoading ? 'Sending...' : 'Send Verification Link'}
                  </button>
                </div>
              </form>
            ) : deleteAccountMode === 'pending_verification' ? (
              /* Option 2 Pending Verification View (Old Admin stays active until verified) */
              <div>
                <div
                  style={{
                    padding: '0.85rem 0.95rem',
                    borderRadius: '8px',
                    background: 'rgba(194, 65, 12, 0.08)',
                    border: '1px solid rgba(194, 65, 12, 0.25)',
                    color: '#9a3412',
                    fontSize: '0.86rem',
                    fontWeight: 600,
                    marginBottom: '0.85rem',
                    lineHeight: 1.45,
                  }}
                >
                  Waiting for <strong>{pendingAdminTransfer?.email}</strong> to verify via their email link.
                </div>
                <p style={{ fontSize: '0.83rem', color: 'var(--text-secondary)', marginBottom: '0.75rem', lineHeight: 1.5 }}>
                  Your Administrator account will remain active until the new administrator verifies using the Organisation Code and OTP.
                </p>
                {pendingAdminTransfer?.expiresAt && (
                  <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '1.15rem' }}>
                    Link expires at: {new Date(pendingAdminTransfer.expiresAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST (24h limit)
                  </p>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    disabled={deleteAccountLoading}
                    onClick={handleCancelPendingTransfer}
                    style={{ color: '#dc2626', borderColor: 'rgba(220, 38, 38, 0.3)' }}
                  >
                    {deleteAccountLoading ? 'Cancelling...' : 'Cancel Transfer'}
                  </button>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    onClick={closeDeleteAccountModal}
                  >
                    Done
                  </button>
                </div>
              </div>
            ) : (
              /* Option 3: Confirm Delete Account & Organisation */
              <div>
                <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)', marginBottom: '1.25rem', lineHeight: 1.5 }}>
                  Permanently delete your account along with <strong>{orgProfile?.name || user?.orgName || 'this organisation'}</strong>? This cannot be undone.
                </p>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem' }}>
                  <button
                    type="button"
                    className="dash-btn-secondary"
                    disabled={deleteAccountLoading}
                    onClick={() => {
                      setDeleteAccountError('');
                      setDeleteAccountMode(null);
                    }}
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    className="dash-btn-primary"
                    disabled={deleteAccountLoading}
                    onClick={handleDeleteOrgAndAdmin}
                    style={{ background: '#dc2626', borderColor: '#dc2626' }}
                  >
                    {deleteAccountLoading ? 'Deleting...' : 'Delete Organisation'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
