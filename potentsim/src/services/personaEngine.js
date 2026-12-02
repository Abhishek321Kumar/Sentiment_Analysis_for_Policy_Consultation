/**
 * PotentSim Persona & Response Synthesis Engine
 * Generates realistic, non-redundant, topic-aware human feedback via AI (Gemini)
 * or Combinatorial Offline Contextual Synthesis with strict de-duplication.
 */

export const SENTIMENT_BIAS_MODES = [
  {
    id: 'POSITIVE',
    label: 'Majority Positive',
    ratioLabel: '60% Positive · 25% Neutral · 15% Negative',
    description: 'Balances overall supportive feedback with realistic neutral suggestions and measured concerns.',
    color: '#10b981',
    bg: 'rgba(16, 185, 129, 0.14)',
  },
  {
    id: 'NEUTRAL',
    label: 'Majority Neutral',
    ratioLabel: '60% Neutral · 20% Positive · 20% Negative',
    description: 'Focuses on pragmatic, balanced middle-ground feedback alongside equal positive and critical views.',
    color: '#f59e0b',
    bg: 'rgba(245, 158, 11, 0.14)',
  },
  {
    id: 'NEGATIVE',
    label: 'Majority Negative',
    ratioLabel: '60% Negative · 25% Neutral · 15% Positive',
    description: 'Highlights operational friction and critical concerns while preserving balanced neutral and supportive voices.',
    color: '#ef4444',
    bg: 'rgba(239, 68, 68, 0.14)',
  },
];

export function normalizeSentimentBias(mode) {
  const clean = String(mode || 'POSITIVE').toUpperCase().trim();
  return ['POSITIVE', 'NEUTRAL', 'NEGATIVE'].includes(clean) ? clean : 'POSITIVE';
}

/**
 * Resolves a balanced per-(stakeholder, question) sentiment tone according to the selected majority ratio
 * without making responses overly aggressive or one-sided.
 */
function resolveTargetTone(seed, sentimentBias = 'POSITIVE') {
  const mode = normalizeSentimentBias(sentimentBias);
  const bucket = hashStr(`${seed}::bias:${mode}`) % 20;
  if (mode === 'NEGATIVE') {
    if (bucket < 12) return 'NEGATIVE'; // 60%
    if (bucket < 17) return 'NEUTRAL';  // 25%
    return 'POSITIVE';                  // 15%
  }
  if (mode === 'NEUTRAL') {
    if (bucket < 12) return 'NEUTRAL';  // 60%
    if (bucket < 16) return 'POSITIVE'; // 20%
    return 'NEGATIVE';                  // 20%
  }
  if (bucket < 12) return 'POSITIVE';   // 60%
  if (bucket < 17) return 'NEUTRAL';    // 25%
  return 'NEGATIVE';                    // 15%
}

export const ARCHETYPES = [
  {
    id: 'OPTIMIST',
    name: 'Progressive Innovator',
    badge: 'Optimistic & Forward-Looking',
    color: '#16a34a',
    bg: 'rgba(22, 163, 74, 0.1)',
    description: 'Enthusiastic about institutional progress, modern workflows, flexibility, and proactive adoption.',
    preferredRating: 5,
  },
  {
    id: 'PRAGMATIST',
    name: 'Pragmatic Realist',
    badge: 'Operational & Feasibility Minded',
    color: '#d97706',
    bg: 'rgba(217, 119, 6, 0.1)',
    description: 'Focuses on day-to-day workload, realistic delivery milestones, shift handoffs, and operational bottlenecks.',
    preferredRating: 3,
  },
  {
    id: 'GOVERNANCE',
    name: 'Governance Guardian',
    badge: 'Policy & Transparency Minded',
    color: '#6366f1',
    bg: 'rgba(99, 102, 241, 0.1)',
    description: 'Prioritizes compliance integrity, clear escalation pathways, data confidentiality, and standardized SOPs.',
    preferredRating: 4,
  },
  {
    id: 'RESOURCE',
    name: 'Resource Champion',
    badge: 'Tooling & Capacity Focused',
    color: '#0284c7',
    bg: 'rgba(2, 132, 199, 0.1)',
    description: 'Advocates for adequate hardware/software tooling, team bandwidth, dedicated training hours, and support staff.',
    preferredRating: 4,
  },
  {
    id: 'LEARNER',
    name: 'Growth & Mentorship Seeker',
    badge: 'Early Career & Learning Focused',
    color: '#ec4899',
    bg: 'rgba(236, 72, 153, 0.1)',
    description: 'Cares deeply about peer collaboration, spontaneous guidance from senior leaders, and accessible documentation.',
    preferredRating: 4,
  },
  {
    id: 'CRITIC',
    name: 'Direct Evaluator',
    badge: 'Critical & Detail-Oriented',
    color: '#ef4444',
    bg: 'rgba(239, 68, 68, 0.1)',
    description: 'Points out practical friction, response delays, edge cases, and areas needing immediate improvement.',
    preferredRating: 2,
  },
];

// Session-wide registry of generated open-text responses to guarantee zero duplicates across stakeholders or questions
const usedOpenTextSet = new Set();

function hashStr(str = '') {
  let h = 2166136261;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

function getStakeholderIdentityKey(stakeholder = {}) {
  const first = stakeholder.first_name || stakeholder.firstName || '';
  const last = stakeholder.last_name || stakeholder.lastName || '';
  const email = stakeholder.email || stakeholder.toEmail || '';
  const dept = stakeholder.department || '';
  const desig = stakeholder.designation || '';
  const cat = stakeholder.category || '';
  const id = stakeholder.id || stakeholder.stakeholder_id || '';
  const tok = stakeholder.token || '';
  return `${id}::${tok}::${email}::${first}::${last}::${dept}::${desig}::${cat}`;
}

/**
 * Deterministically assigns an archetype to a stakeholder based on their unique identity + attributes
 */
export function assignStakeholderPersona(stakeholder, index = 0) {
  if (!stakeholder) return ARCHETYPES[0];

  const idKey = getStakeholderIdentityKey(stakeholder);
  const h = hashStr(`${idKey}::${index}`);
  const category = (stakeholder.category || '').toLowerCase();
  const designation = (stakeholder.designation || '').toLowerCase();
  const department = (stakeholder.department || '').toLowerCase();

  // Mix role-affinity with identity hash so even people in the same department get varied personas
  if (h % 6 === 5) {
    return ARCHETYPES[5]; // Direct Evaluator (Critic) for realistic critical feedback distribution
  }
  if ((category.includes('student') || designation.includes('trainee') || designation.includes('intern')) && h % 2 === 0) {
    return ARCHETYPES[4];
  }
  if ((category.includes('department head') || designation.includes('director') || department.includes('legal')) && h % 2 === 0) {
    return ARCHETYPES[2];
  }
  if ((department.includes('finance') || department.includes('procurement') || category.includes('supplier')) && h % 2 === 0) {
    return ARCHETYPES[3];
  }
  if ((department.includes('operation') || designation.includes('manager')) && h % 2 === 0) {
    return ARCHETYPES[1];
  }

  return ARCHETYPES[h % ARCHETYPES.length];
}

/**
 * Detects the domain topic and specific question intent from questionText + campaign metadata
 */
function analyzeQuestionContext(questionText = '', campaignTitle = '', campaignDesc = '') {
  const q = questionText.toLowerCase();
  const camp = `${campaignTitle} ${campaignDesc}`.toLowerCase();
  const combined = `${q} ${camp}`;

  // 1. Specific question intent
  let intent = 'GENERAL';
  if (/wait(ed)?\s+longer|wait\s+time|took\s+too\s+long|response\s+time|slow\s+response|delay|turnaround/i.test(q)) {
    intent = 'WAIT_TIME';
  } else if (/helpful|impressive|went\s+well|appreciated|positive\s+experience|stood\s+out|work(ed)?\s+well|best\s+part|like\s+most/i.test(q)) {
    intent = 'POSITIVE_EXPERIENCE';
  } else if (/frustrat|disappoint|concern|challenge|worry|problem|issue|pain\s+point|bottleneck|difficult|unsatisfied|dislike/i.test(q)) {
    intent = 'FRUSTRATION_CONCERN';
  } else if (/suggest|improve|recommend|change|wish|future|better|additional|what\s+else|advice|adjustment/i.test(q)) {
    intent = 'SUGGESTION';
  } else if (/satisfied|satisfaction|overall|feel\s+about|opinion|thoughts/i.test(q)) {
    intent = 'OVERALL_OPINION';
  }

  // 2. Domain topic
  let domain = 'GENERAL_POLICY';
  if (/support|agent|customer|ticket|helpdesk|service|call|chat|issue\s+resolution|request\s+status/i.test(q) || /customer\s+support|service/i.test(camp)) {
    domain = 'CUSTOMER_SUPPORT';
  } else if (/safety|site|hazard|ppe|emergency|incident|inspection|operational\s+readiness|equipment/i.test(combined)) {
    domain = 'SAFETY_OPS';
  } else if (/communicat|collaborat|handoff|cross-functional|meeting|async|information\s+sharing|channel/i.test(combined)) {
    domain = 'COMMUNICATION';
  } else if (/remote|hybrid|work-from-home|wfh|on-site|flexible\s+hours|overlap\s+hours/i.test(combined)) {
    domain = 'HYBRID_WORK';
  } else if (/training|onboarding|mentor|learning|skill|workshop|career/i.test(combined)) {
    domain = 'TRAINING';
  }

  return { intent, domain };
}

/**
 * Builds a unique, natural human response tailored to the question's exact intent, domain, and sentiment target
 */
function synthesizeUniqueOpenText(question, stakeholder, persona, campaign, sentimentBias = 'POSITIVE') {
  const qText = question.questionText || '';
  const dept = (stakeholder.department || 'General').trim();
  const desig = (stakeholder.designation || 'Member').trim();
  const cat = (stakeholder.category || 'Stakeholder').trim();
  const idKey = getStakeholderIdentityKey(stakeholder);
  const baseSeed = hashStr(`${idKey}::Q:${question.id || ''}::${question.questionOrder || ''}::${qText}`);

  const { intent, domain } = analyzeQuestionContext(qText, campaign?.title, campaign?.description);

  // Determine target tone respecting selected majority bias (~60/25/15 or ~60/20/20 ratio)
  const tone = resolveTargetTone(baseSeed, sentimentBias);

  // Optional context phrases (used in only ~50% of responses and varied in phrasing so responses never look templated)
  const roleMentions = [
    '',
    '',
    '',
    `From my experience in ${dept}, `,
    `Working as a ${desig}, `,
    `On the ${dept} side, `,
    `Speaking from a ${cat.toLowerCase()} perspective, `,
    `In our day-to-day work in ${dept}, `,
    `For those of us handling ${dept.toLowerCase()} tasks, `,
    '',
  ];

  // Domain & Intent specific sentence banks with rich lexical variety
  let openings = [];
  let corePoints = [];
  let closings = [];

  if (domain === 'CUSTOMER_SUPPORT') {
    if (intent === 'POSITIVE_EXPERIENCE') {
      if (tone === 'NEGATIVE') {
        openings = [
          'Honestly, nothing particularly stood out positively in my last few service interactions because routine requests still suffered repeated delays.',
          'Rather than highlighting a smooth ticket, my recent inquiries ran into slow handoffs and conflicting troubleshooting advice.',
          'Unfortunately, my recent experience was disappointing because urgent tickets stayed stuck in the queue without visible updates.',
          'My recent service requests were frustrating because agents relied on unhelpful links instead of checking the actual problem.',
          'No recent ticket felt smooth at all; even simple configuration questions caused confusion and delays.',
          'Response quality felt inconsistent and frustrating during my last urgent ticket when ownership was unclear.',
        ];
        corePoints = [
          'Lack of consistent ownership from the first reply wasted time and caused unnecessary confusion.',
          'Repeating account details across agents creates real friction for routine issues.',
          'When urgent blockers drag out without progress notes, team productivity suffers.',
          'Generic scripted replies instead of real diagnostic checks remain a major frustration.',
          'Weak handoffs between tier-1 and specialists make the workflow unreliable.',
        ];
        closings = [
          'Missing ownership across shifts continues to hurt the experience.',
          'Fixing escalation delays should be an urgent priority.',
          '',
        ];
      } else if (tone === 'NEUTRAL') {
        openings = [
          'Most of my recent service interactions were routine and standard, getting basic items handled without anything especially notable.',
          'Agents follow the standard checklist step by step, and resolution speed varies depending on the ticket type.',
          'The live chat processes simple requests in a standard manner, while multi-step cases move at a regular queue pace.',
          'My experience was routine overall—the representative logged ticket receipt and followed up through standard email.',
          'The helpdesk handles ordinary account queries at a typical weekday pace without unusual delays or extras.',
          'Interactions stayed strictly procedural, following the posted steps from initial entry through closure.',
        ];
        corePoints = [
          'Adding a short summary note when closing routine tickets keeps records organized for later reference.',
          'Slightly quicker routing on mid-tier inquiries would tighten turnaround without needing a major overhaul.',
          'Listing typical queue windows in the portal lets requesters schedule around ordinary wait periods.',
          'Publishing a concise reference FAQ for common steps reduces repeat intake questions for both sides.',
        ];
        closings = [
          '',
          'Overall it functions steadily for ordinary day-to-day queries.',
          '',
        ];
      } else {
        openings = [
          'One thing that really stood out recently was how patiently the support rep walked me through a tricky configuration issue.',
          'I had a great interaction last month where the agent actually followed up the next morning to confirm everything was still working.',
          'The best experience I had was when an agent took ownership of my ticket right away instead of bouncing me between three different queues.',
          'I really appreciated when the specialist shared a clear step-by-step screenshot guide so I could resolve similar issues myself next time.',
          'Honestly, the most helpful thing was getting a straight, honest answer on the first call without having to repeat my account details.',
          'A few weeks ago, an agent stayed on the line extra time to make sure our billing discrepancy was completely sorted out.',
          'I was impressed by how quickly the chat support specialist understood the context of our request and escalated it to the right technical lead.',
          'What worked best for me was receiving proactive status updates while the backend team was fixing our account issue.',
          'The agent who handled my last urgent query was super calm, polite, and resolved the blocker in under fifteen minutes.',
          'I loved that the representative didn’t just read off a script—they actually listened to what was going wrong and found a practical workaround.',
        ];
        corePoints = [
          'That level of personal ownership makes a huge difference when you are dealing with tight deadlines.',
          'It saved me at least half a day of back-and-forth emails and left a very positive impression.',
          'Having someone who genuinely knows the product inside out builds a lot of trust.',
          'It showed that the support team actually cares about solving the root problem rather than just closing tickets fast.',
          'Small gestures like summarizing the fix in a follow-up email really elevate the overall support experience.',
          'It turned what could have been a stressful afternoon into a very smooth resolution.',
          'Knowing that competent help is available when things break gives us a lot of confidence.',
          'That kind of clear, jargon-free communication is exactly what good customer service should look like.',
        ];
        closings = [
          '',
          'More of that proactive attitude across all shifts would be fantastic.',
          'I hope the team continues recognizing agents who go the extra mile like that.',
          'If every ticket were handled with that same clarity, satisfaction would be through the roof.',
          '',
        ];
      }
    } else if (intent === 'WAIT_TIME') {
      if (tone === 'POSITIVE') {
        openings = [
          'Thankfully, I have not run into any major delays over the past few months.',
          'So far my wait times have been quite reasonable, usually just a couple of minutes on phone or chat.',
          'I haven’t experienced any frustratingly long waits recently—most of my queries were picked up pretty quickly.',
          'Honestly, initial response times have been solid whenever I reached out during normal business hours.',
          'Queue times have felt fast and responsive lately, even when logging requests during mid-day peaks.',
          'I am very pleased with how rapidly initial triage happens; someone reviews new submissions promptly.',
        ];
        corePoints = [
          'Even when the issue needed a specialist, the first agent acknowledged it right away and set clear expectations.',
          'Getting an immediate ticket confirmation with a realistic timeline kept things stress-free.',
          'Quick first responses make it easy to plan the rest of my workday without wondering if anyone saw the request.',
          'As long as that consistency holds up during busy periods, I have no complaints at all.',
        ];
        closings = ['', 'Keep up the fast initial triage.', ''];
      } else if (tone === 'NEUTRAL') {
        openings = [
          'Wait times have been typical for normal office hours—short on routine chat and slightly longer during afternoon spikes.',
          'I waited roughly ten minutes during a busy afternoon window once, while outside peak hours replies arrived on schedule.',
          'Turnaround on standard inquiries sits near average; neither instant nor severely delayed inside regular queue hours.',
          'Initial acknowledgment arrived via ticket notice, and the follow-up message came through within a regular business cycle.',
          'Queue duration generally depends on ticket scope—simple lookups move fast while multi-team checks take standard time.',
        ];
        corePoints = [
          'Showing an estimated queue count would let callers decide whether to stay on hold or choose an email callback.',
          'Maintaining steady response windows lets teams schedule deliverables around pending requests.',
          'Automated timestamp receipts indicate when an inquiry entered the active queue.',
        ];
        closings = ['', 'Overall wait timing matches average service queues.', ''];
      } else {
        openings = [
          'There was one instance last month where I waited nearly two days just to get an initial reply on an email ticket.',
          'During peak afternoon hours, I had to hold for over twenty minutes before being connected to a live representative.',
          'The longest delay I faced was when my ticket got transferred between departments and sat untouched for 36 hours.',
          'A couple of weeks ago, a high-priority request took almost a full business day to get assigned, which stalled our work.',
          'Initial pickup is usually okay, but waiting for tier-2 technical follow-up once stretched out over three days.',
          'I once submitted a form on Friday afternoon and didn’t hear back until late Tuesday, which was pretty stressful.',
          'Waiting on hold without knowing my position in the queue made a 15-minute wait feel much longer than it needed to be.',
          'When our team hit an urgent blocker, the gap between automated acknowledgment and an actual human reply was too long.',
        ];
        corePoints = [
          'That delay meant we had to postpone a scheduled deliverable and explain the hold-up to our stakeholders.',
          'The hardest part wasn’t even the wait itself, but the lack of status updates while the ticket was sitting in the queue.',
          'It forced us to use a temporary manual workaround until someone finally picked up the case.',
          'When you are blocked on a time-sensitive task, even a few hours of silence creates a lot of unnecessary concern and friction.',
          'Having to chase the ticket twice just to get an estimated resolution time was frustrating.',
          'It slowed down our workflow significantly because nobody knew whether the issue was actively being looked at.',
        ];
        closings = [
          'Wait times need strict queue monitoring and an automated callback option to avoid frustrating delays.',
          'Escalation bottlenecks for urgent tickets remain a major problem.',
          'Missing handoff rules between tier-1 and tier-2 repeatedly stall urgent fixes.',
          '',
        ];
      }
    } else if (intent === 'FRUSTRATION_CONCERN') {
      if (tone === 'POSITIVE') {
        openings = [
          'Honestly, I have not run into major frustrations lately—the support process has felt well organized and responsive.',
          'Thankfully my recent tickets resolved smoothly without needing repeated follow-ups or unclear handoffs.',
          'I do not have any major concerns at the moment; clear documentation and helpful agents kept everything straightforward.',
          'So far things have worked reliably whenever our team submitted requests, with helpful guidance along the way.',
          'I feel confident in how tickets are handled right now—communication has been respectful, clear, and timely.',
        ];
        corePoints = [
          'Maintaining clear escalation notes behind the scenes makes every follow-up easy and stress-free.',
          'Sticking with transparent status replies builds strong trust across teams.',
          'Keeping this same consistent follow-through will keep overall satisfaction very strong.',
        ];
        closings = ['', 'Keep continuing with this steady level of support.', ''];
      } else if (tone === 'NEUTRAL') {
        openings = [
          'Workflows operate according to standard ticket procedures, with occasional extra steps when requests move across shifts.',
          'Most routine requests follow expected queue timing, while multi-step items wait for standard review cycles.',
          'Questions are logged through the intake portal as outlined, though follow-up messages sometimes arrive separately.',
          'Standard cases proceed along posted timelines, whereas edge cases go through routine departmental triage.',
          'Overall the workflow follows standard procedure; minor updates to status notes would keep handoffs organized.',
        ];
        corePoints = [
          'Including a concise timestamp whenever ticket ownership changes keeps teams aligned.',
          'Grouping prerequisite fields inside the intake form cuts down on routine back-and-forth.',
          'Keeping shift handoff summaries structured maintains consistent context across teams.',
        ];
        closings = ['', 'Standard refinements would keep handoffs uniform.', ''];
      } else {
        openings = [
          'The most frustrating part is repeating the exact same issue details every time a ticket moves to a new agent.',
          'My biggest concern is that email replies feel unhelpful and fail to address the specific problem I reported.',
          'What disappoints me most is the complete lack of visibility once a complex issue gets escalated.',
          'Tickets sometimes get closed prematurely while the underlying issue is still broken and unresolved.',
          'It is frustrating when service channels go offline outside business hours with no urgent escalation path.',
          'My main gripe is that the automated bot traps users in repetitive loops and delays real help.',
          'Inconsistent advice between agents causes major confusion and wasted effort across tickets.',
          'Tracking open requests across scattered emails is confusing when status links show missing progress notes.',
        ];
        corePoints = [
          'When an issue is already critical, extra administrative hurdles slow everything down.',
          'Agents failing to read prior ticket notes force requesters to repeat everything from scratch.',
          'Unclear ownership across queues creates heavy friction and avoidable delays.',
          'Requesters face frustrating silence when nobody takes accountability for slow fixes.',
          'Generic replies and lack of honest timelines cause disappointment across teams.',
          'Clunky intake forms misroute technical problems and prolong resolution bottlenecks.',
        ];
        closings = [
          '',
          'Fixing broken agent handoffs remains a critical gap.',
          'Lack of shared internal notes causes unnecessary delays.',
          '',
        ];
      }
    } else {
      // SUGGESTION or OVERALL_OPINION for CUSTOMER_SUPPORT
      if (tone === 'POSITIVE') {
        openings = [
          'Overall I’m quite satisfied with the support quality—the team is courteous, knowledgeable, and genuinely tries to help.',
          'My experience with customer support has been very positive, especially when using live chat for quick troubleshooting.',
          'I think the support team does a great job handling day-to-day questions with professionalism and clear guidance.',
          'Support has definitely improved over the past few months; response quality is much sharper and more consistent now.',
          'I’m happy with the service overall—most routine issues get sorted out on the first contact without any fuss.',
        ];
        corePoints = [
          'To make it even better, adding a self-service status dashboard with live agent notes would be a great upgrade.',
          'Expanding live chat coverage into early evening hours would be super convenient for teams wrapping up late tasks.',
          'A short callback option when phone queues are busy would make the experience completely seamless.',
          'Keeping a searchable library of common troubleshooting walkthroughs would also help users solve minor things instantly.',
          'Maintaining this level of friendly, direct communication will keep satisfaction scores strong.',
        ];
        closings = ['', 'Overall, the team is heading in a very good direction.', ''];
      } else if (tone === 'NEGATIVE') {
        openings = [
          'Right now, the service workflow feels fragmented and confusing whenever an issue goes beyond routine steps.',
          'There is a serious gap between initial ticket pickup and actual issue resolution on complex requests.',
          'Lack of reliable escalation paths causes urgent operational blockers to stall for far too long.',
          'Helpdesk responses feel inconsistent across shifts, causing frustrating delays as tickets bounce between queues.',
          'Repeating the same context across multiple replies makes handling complex cases exhausting and difficult.',
        ];
        corePoints = [
          'Excessive time is wasted waiting on slow handoffs between frontline agents and technical teams.',
          'Insufficient diagnostic access forces frontline agents to escalate routine problems unnecessarily.',
          'Missing SLA enforcement lets idle tickets sit unresolved for days without alerts.',
          'Leaving requesters without status notes during long delays causes heavy frustration.',
        ];
        closings = ['Until broken handoffs are fixed, complex tickets will keep causing friction.', ''];
      } else {
        openings = [
          'The service operates in line with standard queues for ordinary questions, while complex items undergo longer multi-team review.',
          'Service desk responses follow posted weekday hours, with timing varying across chat, phone, and email channels.',
          'The current workflow handles everyday lookups in a routine manner alongside standard escalation steps.',
          'Service teams process ordinary inquiries via standard scripts, with typical wait times during mid-day volume.',
          'Most day-to-day submissions follow standard ticket tracking and scheduled email updates.',
        ];
        corePoints = [
          'Documenting escalation criteria in a reference sheet would align expectations across departments.',
          'Standardizing how agents log troubleshooting steps keeps ticket records uniform across teams.',
          'Displaying an estimated review window upon ticket intake keeps requesters informed.',
        ];
        closings = ['', 'Overall it reflects a standard service cadence.'];
      }
    }
  } else if (domain === 'SAFETY_OPS') {
    if (tone === 'POSITIVE') {
      openings = [
        'The updated safety checklists and pre-shift inspection routines are clear, practical, and easy for crews to follow.',
        'I strongly support the stronger focus on site readiness and preventive equipment checks before daily operations begin.',
        'Having well-defined emergency escalation protocols gives everyone on the floor much better confidence.',
        'The clearer signage requirements and digital incident reporting workflow are a big step forward for operational safety.',
        'I appreciate that these readiness guidelines focus on real on-ground prevention rather than just paperwork.',
      ];
      corePoints = [
        'Making the inspection log mobile-friendly means supervisors can flag and fix hazards on the spot.',
        'Regular 5-minute toolbox briefings keep safety top of mind without slowing down shift handoffs.',
        'Clear accountability for equipment maintenance will definitely reduce unplanned downtime and near-misses.',
        'When everyone knows the exact shutdown and escalation steps, response times during incidents improve dramatically.',
      ];
      closings = ['', 'This is a solid, well-thought-out operational standard.', ''];
    } else if (tone === 'NEGATIVE') {
      openings = [
        'My main concern is that the new inspection sign-off steps add too much administrative delay during tight shift changes.',
        'Safety checklists create bottlenecks if replacement PPE and spare safety gear are out of stock on-site.',
        'Right now, the incident reporting form has too many rigid mandatory fields, which discourages quick reporting of minor incidents.',
        'Coordination rules remain vague and confusing when third-party contractors and internal crews share the same zone.',
      ];
      corePoints = [
        'If supervisors spend thirty minutes filling out duplicate logs at every shift change, floor supervision suffers.',
        'Focusing the checklist strictly on high-risk controls reduces fatigue among ground staff.',
        'Slow maintenance turnaround for faulty safety hardware needs urgent policy attention.',
      ];
      closings = ['The reporting workflow feels overloaded and needs revision before rollout.', ''];
    } else {
      openings = [
        'The safety framework covers baseline inspection steps, though checklist length depends on each site’s operational profile.',
        'The operational readiness rules outline daily procedures alongside scheduled drills across facilities.',
        'The guidelines specify shift-handover sign-offs with set windows allocated for routine verification.',
      ];
      corePoints = [
        'Running a two-week observation period at one site will document exact timing during shift transitions.',
        'Placing reference diagrams near machinery lets operators verify steps during routine checks.',
      ];
      closings = [''];
    }
  } else if (domain === 'COMMUNICATION') {
    if (tone === 'POSITIVE') {
      openings = [
        'Setting clear norms around which channel to use for urgent vs. routine updates will cut down on message clutter significantly.',
        'I really like the emphasis on shared project summaries and transparent cross-team updates.',
        'Standardizing how we document decisions after meetings will save everyone hours of searching through old chat threads.',
        'This framework addresses a real need—having structured handoff notes between teams will make collaboration much smoother.',
        'Encouraging concise written updates instead of unnecessary status meetings is a huge win for deep focus work.',
      ];
      corePoints = [
        'When action items and owners are visible in one central place, fewer tasks slip through the cracks.',
        'It makes cross-departmental coordination much more predictable and reduces last-minute surprises.',
        'Clear response-time expectations help people focus without feeling pressured to monitor chat every second.',
        'Newer team members can get up to speed on project context much faster when documentation is consistent.',
      ];
      closings = ['', 'Looking forward to seeing this rolled out across teams.', ''];
    } else if (tone === 'NEGATIVE') {
      openings = [
        'My biggest worry is that adding another mandatory weekly status report will create unnecessary busywork and overload.',
        'Right now, information is scattered across too many tools—email, chat, shared drives, and task boards—causing confusion.',
        'Different turnaround expectations across departments mean urgent dependencies still sit delayed for days.',
        'Too many people get copied on every thread, causing notification overload where critical updates get buried.',
      ];
      corePoints = [
        'Without retiring redundant templates, staff face extra reporting burden every week.',
        'Lack of a single central record forces teams to search multiple channels for decisions.',
        'Without designated escalation owners per department, cross-team bottlenecks will persist.',
      ];
      closings = ['Adding extra templates without cutting legacy tools worsens administrative strain.', ''];
    } else {
      openings = [
        'The communication policy outlines standard channel choices and routine team synchronization intervals.',
        'The draft sets cross-team status cadence using structured weekly summaries across project squads.',
        'Channel conventions assign urgent notices to direct pings and general updates to central project boards.',
      ];
      corePoints = [
        'A concise one-page reference matrix listing each channel purpose would summarize team rules in one place.',
        'Reviewing channel usage patterns after 30 days will provide baseline operational metrics.',
      ];
      closings = [''];
    }
  } else {
    // HYBRID_WORK, TRAINING, or GENERAL_POLICY
    if (tone === 'POSITIVE') {
      openings = [
        'The proposed policy strikes a very healthy balance between clear organizational standards and day-to-day practical flexibility.',
        'I’m fully supportive of this direction—it sets transparent expectations that everyone can understand and follow.',
        'This update feels thoughtful and well-aligned with how our teams actually operate on the ground.',
        'What I appreciate most is that the guidelines are straightforward and focus on outcomes rather than micromanagement.',
        'Having a consistent, written framework replaces guesswork and makes decision-making much fairer across teams.',
        'I think this is a very positive step forward that will improve both team accountability and morale.',
      ];
      corePoints = [
        'Giving managers clear guardrails while trusting teams to manage their schedules will boost productivity.',
        'It addresses several grey areas we used to debate repeatedly during planning sessions.',
        'Rolling this out with a concise FAQ and practical examples will make adoption quick and painless.',
        'The emphasis on fairness and clear communication will help different cohorts work together seamlessly.',
        'It provides the structure we need as we scale without adding unnecessary bureaucratic friction.',
      ];
      closings = ['', 'I’d recommend moving forward with this framework.', ''];
    } else if (tone === 'NEGATIVE') {
      openings = [
        'Some of the proposed rules feel overly rigid for teams dealing with unpredictable daily workloads.',
        'My main concern is that a rigid one-size-fits-all requirement creates conflict across varying department schedules.',
        'The approval and compliance steps look overly complicated for routine situations and slow down delivery.',
        'I worry that without extra bandwidth or tooling, these new requirements strain busy teams and cause delays.',
        'The current draft leaves too many edge cases vague and unresolved, creating confusion during rollout.',
      ];
      corePoints = [
        'Strict uniform mandates create scheduling difficulty for operational and client-facing functions.',
        'Multi-level sign-offs for minor exceptions add heavy administrative burden for line managers.',
        'Unclear handling during peak-load windows increases risk of missed milestones.',
      ];
      closings = ['The exception process remains too restrictive and requires major revision.', ''];
    } else {
      openings = [
        'The proposal outlines standard operational terms, with specific rollout parameters left to departmental leads.',
        'The draft sets phased review checkpoints alongside standard documentation across cohorts.',
        'Core provisions cover ordinary workflows while routine exceptions follow established team sign-off steps.',
        'Policy sections follow existing governance templates with scheduled check-ins across the quarter.',
      ];
      corePoints = [
        'Providing a brief reference sheet for team leads will standardize day-to-day implementation.',
        'Documenting department discretion on scheduling gives teams a defined operating baseline.',
        'Holding a 30-day checkpoint lets coordinators observe how teams apply the rules in practice.',
      ];
      closings = [''];
    }
  }

  // Combinatorial selection with guaranteed collision avoidance across all stakeholders and questions
  const totalOpenings = openings.length;
  const totalCores = corePoints.length;
  const totalClosings = closings.length;
  const totalRoles = roleMentions.length;

  for (let attempt = 0; attempt < 120; attempt++) {
    const seed = hashStr(`${baseSeed}::attempt:${attempt}`);
    const oIdx = (seed + attempt * 3) % totalOpenings;
    const cIdx = (Math.floor(seed / 7) + attempt * 5) % totalCores;
    const clIdx = (Math.floor(seed / 23) + attempt * 2) % totalClosings;
    const rIdx = (Math.floor(seed / 41) + attempt) % totalRoles;

    const rolePrefix = roleMentions[rIdx];
    let opening = openings[oIdx];
    if (rolePrefix && opening.length > 1) {
      // Lowercase first letter unless it starts with "I " or "I'" or "I’" or an acronym
      if (!/^I[\s'’]|^[A-Z]{2,}/.test(opening)) {
        opening = rolePrefix + opening.charAt(0).toLowerCase() + opening.slice(1);
      } else {
        opening = `${rolePrefix}${opening}`;
      }
    }

    const core = corePoints[cIdx];
    const closing = closings[clIdx];

    // Vary sentence structure length naturally (1, 2, or 3 sentences)
    const structureMode = (seed + attempt) % 4;
    let candidate = '';
    if (structureMode === 0) {
      candidate = `${opening} ${core}`;
    } else if (structureMode === 1 && closing) {
      candidate = `${opening} ${core} ${closing}`;
    } else if (structureMode === 2) {
      candidate = `${core} ${opening}`;
    } else {
      candidate = closing ? `${opening} ${closing}` : `${opening} ${core}`;
    }

    candidate = candidate.replace(/\s+/g, ' ').trim();

    if (!usedOpenTextSet.has(candidate)) {
      usedOpenTextSet.add(candidate);
      return candidate;
    }
  }

  // Fallback with unique stakeholder perspective tag if all 120 permutations collided
  const uniqueFallback = `${openings[baseSeed % totalOpenings]} ${corePoints[(baseSeed >> 3) % totalCores]} (Perspective from ${desig} in ${dept}).`;
  usedOpenTextSet.add(uniqueFallback);
  return uniqueFallback;
}

function pickOptionByTone(options, targetTone, seed) {
  if (!Array.isArray(options) || options.length === 0) return 'Option 1';
  if (options.length === 1) return options[0];

  const posPattern = /\b(strongly\s+agree|agree|very\s+satisfied|satisfied|very\s+safe|safe|yes|always|excellent|helpful|support|positive|good)\b/i;
  const negPattern = /\b(strongly\s+disagree|disagree|dissatisfied|unsafe|no\b|rarely|never|poor|critical|negative|worst|difficult)\b/i;
  const neuPattern = /\b(neutral|sometimes|neither|moderate|somewhat|average|depends|occasionally|unsure|fair)\b/i;

  const posIndices = [];
  const neuIndices = [];
  const negIndices = [];
  options.forEach((opt, i) => {
    const txt = String(opt || '').trim();
    if (neuPattern.test(txt)) neuIndices.push(i);
    else if (negPattern.test(txt)) negIndices.push(i);
    else if (posPattern.test(txt)) posIndices.push(i);
  });

  const hasClearScale = posIndices.length > 0 && negIndices.length > 0;
  if (hasClearScale) {
    if (targetTone === 'POSITIVE' && posIndices.length > 0) {
      return options[posIndices[seed % posIndices.length]];
    }
    if (targetTone === 'NEGATIVE' && negIndices.length > 0) {
      return options[negIndices[seed % negIndices.length]];
    }
    if (targetTone === 'NEUTRAL' && neuIndices.length > 0) {
      return options[neuIndices[seed % neuIndices.length]];
    }
  }

  const len = options.length;
  const mid = Math.floor(len / 2);
  if (targetTone === 'POSITIVE') {
    const span = Math.max(1, Math.min(2, len));
    return options[seed % span];
  }
  if (targetTone === 'NEGATIVE') {
    const span = Math.max(1, Math.min(2, len));
    const idx = len - 1 - (seed % span);
    return options[Math.max(0, idx)];
  }
  return options[mid];
}

/**
 * Smart Offline Contextual Generator
 * Generates rich, authentic, unique feedback responses based on question text, stakeholder identity, persona, and sentiment bias.
 */
export function generateOfflineAnswer(question, stakeholder, persona, campaign, sentimentBias = 'POSITIVE') {
  const qType = (question.questionType || 'TEXT').toUpperCase();
  const options = Array.isArray(question.options) ? question.options : [];
  const idKey = getStakeholderIdentityKey(stakeholder);
  const seed = hashStr(`${idKey}::Q:${question.id || ''}::${question.questionOrder || ''}::${question.questionText || ''}`);
  const targetTone = resolveTargetTone(seed, sentimentBias);

  // 1. RATING (Distributed according to selected sentiment bias ratio)
  if (qType === 'RATING') {
    const min = question.minValue ?? 1;
    const max = question.maxValue ?? 5;
    const mid = Math.round((min + max) / 2);
    if (targetTone === 'POSITIVE') {
      const highLow = Math.max(min, max - 1);
      return seed % 2 === 0 ? max : highLow;
    }
    if (targetTone === 'NEGATIVE') {
      const lowHigh = Math.min(max, min + 1);
      return seed % 5 < 2 ? min : lowHigh;
    }
    return mid;
  }

  // 2. RADIO / DROPDOWN (Tone-weighted realistic distribution across all options)
  if (qType === 'RADIO' || qType === 'DROPDOWN') {
    return pickOptionByTone(options, targetTone, seed);
  }

  // 3. CHECKBOX (Pick 1 to 3 distinct options weighted per stakeholder+question seed and bias)
  if (qType === 'CHECKBOX') {
    if (options.length === 0) return [];
    if (options.length === 1) return options;
    const countToPick = Math.min(options.length, 1 + (seed % Math.min(3, options.length)));
    const firstOpt = pickOptionByTone(options, targetTone, seed);
    const picked = [firstOpt];
    for (let i = 1; i < options.length && picked.length < countToPick; i++) {
      const opt = options[(seed + i * 3) % options.length];
      if (!picked.includes(opt)) picked.push(opt);
    }
    return picked;
  }

  // 4. OPEN TEXT (Combinatorial, topic-aware, strictly de-duplicated human synthesis)
  return synthesizeUniqueOpenText(question, stakeholder, persona, campaign, sentimentBias);
}

/**
 * AI Response Generator (Google Gemini API)
 * Calls Gemini directly with a tailored role-play prompt for maximum realism.
 * Automatically falls back to generateOfflineAnswer if API key is invalid or request fails.
 */
export async function generateAIAnswer(apiKey, question, stakeholder, persona, campaign, sentimentBias = 'POSITIVE') {
  if (!apiKey || !apiKey.trim()) {
    return generateOfflineAnswer(question, stakeholder, persona, campaign, sentimentBias);
  }

  const qType = (question.questionType || 'TEXT').toUpperCase();

  // Closed questions don't need heavy LLM tokens; handle them cleanly & consistently
  if (qType !== 'TEXT') {
    return generateOfflineAnswer(question, stakeholder, persona, campaign, sentimentBias);
  }

  const idKey = getStakeholderIdentityKey(stakeholder);
  const seed = hashStr(`${idKey}::Q:${question.id || ''}::${question.questionOrder || ''}::${question.questionText || ''}`);
  const targetTone = resolveTargetTone(seed, sentimentBias);
  const toneInstruction =
    targetTone === 'NEGATIVE'
      ? 'Constructive-critical tone: point out realistic operational gaps, delays, or concerns clearly.'
      : targetTone === 'NEUTRAL'
        ? 'Balanced-neutral tone: weigh trade-offs calmly without strong praise or harsh criticism.'
        : 'Supportive-positive tone: highlight practical benefits and positive experiences clearly.';

  const prompt = `You are roleplaying as an authentic real human stakeholder participating in a feedback consultation survey.

STAKEHOLDER PROFILE:
- Name: ${stakeholder.first_name || stakeholder.firstName || 'Colleague'} ${stakeholder.last_name || stakeholder.lastName || ''}
- Department: ${stakeholder.department || 'General'}
- Job Role: ${stakeholder.designation || 'Team Member'} (${stakeholder.category || 'Stakeholder'})
- Persona Style: ${persona.name} (${persona.description})
- Organization: ${campaign?.organisation_name || 'Our Organization'}

CONSULTATION CONTEXT:
- Title: "${campaign?.title || 'Consultation Survey'}"
- Summary: "${campaign?.description || 'Feedback consultation.'}"

QUESTION TO ANSWER:
"${question.questionText}"

CRITICAL WRITING GUIDELINES:
1. Directly answer the specific question asked above in a natural, conversational human voice (1 to 3 sentences).
2. Sentiment guidance: ${toneInstruction}
3. Make your phrasing unique to your role and persona—do NOT use generic boilerplate or corporate buzzwords.
4. Do NOT use quotation marks, greetings, or sign-offs. Start directly with your response.`;

  try {
    const cleanKey = apiKey.trim();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${cleanKey}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.85,
          maxOutputTokens: 220,
        },
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!res.ok) {
      return generateOfflineAnswer(question, stakeholder, persona, campaign, sentimentBias);
    }

    const data = await res.json();
    const candidateText = data.candidates?.[0]?.content?.parts?.[0]?.text;

    if (candidateText && candidateText.trim().length >= 10) {
      const cleaned = candidateText.trim().replace(/^["']|["']$/g, '');
      if (!usedOpenTextSet.has(cleaned)) {
        usedOpenTextSet.add(cleaned);
        return cleaned;
      }
    }

    return generateOfflineAnswer(question, stakeholder, persona, campaign, sentimentBias);
  } catch {
    return generateOfflineAnswer(question, stakeholder, persona, campaign, sentimentBias);
  }
}
