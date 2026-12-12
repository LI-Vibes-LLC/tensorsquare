// TensorBank's places, as the owner app lists them (apps/web/src/bank-destinations.json, which dev/bank-destinations.mjs
// writes from the Bank's registry). A copy for square_where (help/places.ts); test/setup-link.test.ts checks it matches.

export const BANK_PLACES: { id: string; label: string; path: string[]; group: string | null; to: string; description: string; synonyms: string[] }[] = [
  {
    "id": "s:/ask",
    "label": "Ask",
    "path": [],
    "group": null,
    "to": "/ask",
    "description": "Ask in plain words; the answer comes from your records, each point with its source.",
    "synonyms": [
      "question",
      "answer",
      "chat",
      "query"
    ]
  },
  {
    "id": "s:/library",
    "label": "Library",
    "path": [],
    "group": null,
    "to": "/library",
    "description": "Search, filter, read and edit every record, or write a new note.",
    "synonyms": [
      "records",
      "notes",
      "documents",
      "files",
      "browse",
      "search records"
    ]
  },
  {
    "id": "s:/review",
    "label": "Review",
    "path": [],
    "group": null,
    "to": "/review",
    "description": "Confirm or correct new records, merge duplicates, and accept or turn down suggestions.",
    "synonyms": [
      "unreviewed",
      "confirm",
      "approve",
      "triage",
      "inbox"
    ]
  },
  {
    "id": "s:/operations",
    "label": "Operations",
    "path": [],
    "group": null,
    "to": "/operations",
    "description": "Everything behind the scenes, in five groups: AI work, Automation, Quality, Health and Data care.",
    "synonyms": [
      "ops",
      "admin",
      "behind the scenes"
    ]
  },
  {
    "id": "s:/commitments",
    "label": "Commitments",
    "path": [],
    "group": null,
    "to": "/commitments",
    "description": "Promises and decisions found in your records: what is open, done or dropped, and why each was decided.",
    "synonyms": [
      "promises",
      "todos",
      "tasks",
      "due",
      "deadlines"
    ]
  },
  {
    "id": "s:/people",
    "label": "People",
    "path": [],
    "group": null,
    "to": "/people",
    "description": "The people and organizations in your records, and what is open with each.",
    "synonyms": [
      "contacts",
      "person",
      "organizations",
      "who"
    ]
  },
  {
    "id": "s:/projects",
    "label": "Projects",
    "path": [],
    "group": null,
    "to": "/projects",
    "description": "Each project’s records and current-state brief; rename or merge projects.",
    "synonyms": [
      "project brief",
      "folders",
      "rename project",
      "merge project"
    ]
  },
  {
    "id": "s:/watching",
    "label": "Watching",
    "path": [],
    "group": null,
    "to": "/watching",
    "description": "Follow a question: when new records match it, you get a short answer.",
    "synonyms": [
      "watch",
      "watches",
      "alerts",
      "monitor",
      "follow",
      "keep an eye on"
    ]
  },
  {
    "id": "s:/docpress",
    "label": "Doc Press",
    "path": [],
    "group": null,
    "to": "/docpress",
    "description": "Start a press: a document kept up to date with a GitHub repository, release by release. Needs GitHub connected (under Import).",
    "synonyms": [
      "document",
      "docs",
      "release notes",
      "changelog",
      "readme",
      "repository",
      "keep a document up to date",
      "maintained document",
      "repository changes",
      "press"
    ]
  },
  {
    "id": "s:/graph",
    "label": "Graph",
    "path": [],
    "group": null,
    "to": "/graph",
    "description": "Explore a map of your records and the links between them.",
    "synonyms": [
      "map",
      "network",
      "links",
      "relations",
      "visualize"
    ]
  },
  {
    "id": "s:/import",
    "label": "Import",
    "path": [],
    "group": null,
    "to": "/import",
    "description": "Connect GitHub and Google; upload files, chat exports and TensorBank packages; set up quick capture.",
    "synonyms": [
      "upload",
      "add files",
      "bring in",
      "connect gmail",
      "connect drive",
      "connect google",
      "accounts"
    ]
  },
  {
    "id": "s:/sources",
    "label": "Sources",
    "path": [],
    "group": null,
    "to": "/sources",
    "description": "For each source: what it collects, how often, and into which project.",
    "synonyms": [
      "collectors",
      "source rules",
      "collection",
      "sync",
      "drive folders"
    ]
  },
  {
    "id": "s:/voice",
    "label": "Voice",
    "path": [],
    "group": null,
    "to": "/voice",
    "description": "Writing voices learned from what bots drafted and what was actually posted.",
    "synonyms": [
      "voice profile",
      "writing style",
      "tone",
      "voice guide"
    ]
  },
  {
    "id": "s:/overview",
    "label": "Overview",
    "path": [],
    "group": null,
    "to": "/overview",
    "description": "Counts, sources and recent activity for the whole bank.",
    "synonyms": [
      "stats",
      "status",
      "numbers",
      "totals"
    ]
  },
  {
    "id": "s:/settings",
    "label": "Settings",
    "path": [],
    "group": null,
    "to": "/settings",
    "description": "Your password and sessions, time zone and quiet hours, AI providers and what they cost, pausing, and deletions.",
    "synonyms": [
      "preferences",
      "account",
      "config",
      "options"
    ]
  },
  {
    "id": "ops:queue",
    "label": "Work queue",
    "path": [
      "Operations"
    ],
    "group": "AI work",
    "to": "/operations?tab=queue",
    "description": "AI work: waiting, in progress and recently done.",
    "synonyms": [
      "pending work",
      "queue",
      "waiting work",
      "backlog",
      "ai work",
      "held work",
      "overdue work"
    ]
  },
  {
    "id": "ops:handoffs",
    "label": "Handoffs",
    "path": [
      "Operations"
    ],
    "group": "AI work",
    "to": "/operations?tab=handoffs",
    "description": "Work one app or bot handed to another; hand work to one yourself.",
    "synonyms": [
      "handed",
      "hand off",
      "hand work to",
      "delegate",
      "pass work"
    ]
  },
  {
    "id": "ops:submissions",
    "label": "Submissions",
    "path": [
      "Operations"
    ],
    "group": "AI work",
    "to": "/operations?tab=submissions",
    "description": "Results workers sent back, and why any were rejected.",
    "synonyms": [
      "results",
      "rejected",
      "refused",
      "submitted"
    ]
  },
  {
    "id": "ops:playbooks",
    "label": "Playbooks",
    "path": [
      "Operations"
    ],
    "group": "AI work",
    "to": "/operations?tab=playbooks",
    "description": "What workers are told to do for each kind of AI work.",
    "synonyms": [
      "prompts",
      "instructions",
      "evals",
      "evaluations"
    ]
  },
  {
    "id": "ops:workers",
    "label": "Workers",
    "path": [
      "Operations"
    ],
    "group": "Automation",
    "to": "/operations?tab=workers",
    "description": "Triggers (webhooks and more) that wake workers, and which connection does each kind of work.",
    "synonyms": [
      "routing",
      "who does the work",
      "worker order",
      "assign work"
    ]
  },
  {
    "id": "ops:schedules",
    "label": "Schedules",
    "path": [
      "Operations"
    ],
    "group": "Automation",
    "to": "/operations?tab=schedules",
    "description": "When the morning briefing, weekly review, wake-ups and jobs run.",
    "synonyms": [
      "briefing time",
      "morning briefing",
      "weekly review",
      "cron",
      "timer",
      "when it runs",
      "run times"
    ]
  },
  {
    "id": "ops:jobs",
    "label": "Jobs",
    "path": [
      "Operations"
    ],
    "group": "Automation",
    "to": "/operations?tab=jobs",
    "description": "Repeatable asks and briefs, and the runs you allow them.",
    "synonyms": [
      "repeatable",
      "recurring",
      "grant runs",
      "standing grant"
    ]
  },
  {
    "id": "ops:lab",
    "label": "Model Lab",
    "path": [
      "Operations"
    ],
    "group": "Quality",
    "to": "/operations?tab=lab",
    "description": "Compare models and effort levels on recent work.",
    "synonyms": [
      "compare models",
      "trial",
      "trials",
      "benchmark",
      "which model",
      "model comparison"
    ]
  },
  {
    "id": "ops:yield",
    "label": "Yield",
    "path": [
      "Operations"
    ],
    "group": "Quality",
    "to": "/operations?tab=yield",
    "description": "How often each kind of AI work is done, empty, right or wrong.",
    "synonyms": [
      "quality",
      "accuracy",
      "spot check results",
      "success rate",
      "reliability"
    ]
  },
  {
    "id": "ops:activity",
    "label": "Activity",
    "path": [
      "Operations"
    ],
    "group": "Health",
    "to": "/operations?tab=activity",
    "description": "Every call, read, save and change, newest first.",
    "synonyms": [
      "audit log",
      "audit trail",
      "log",
      "events",
      "what happened"
    ]
  },
  {
    "id": "ops:system",
    "label": "System",
    "path": [
      "Operations"
    ],
    "group": "Health",
    "to": "/operations?tab=system",
    "description": "Service status, the daily integrity check, disk space and search quality.",
    "synonyms": [
      "version",
      "service status",
      "integrity check",
      "disk space",
      "health check",
      "search index",
      "search quality",
      "export package"
    ]
  },
  {
    "id": "ops:graph",
    "label": "Graph health",
    "path": [
      "Operations"
    ],
    "group": "Health",
    "to": "/operations?tab=graph",
    "description": "Broken links and other graph problems, each with a fix.",
    "synonyms": [
      "broken links",
      "orphans",
      "graph problems"
    ]
  },
  {
    "id": "ops:retention",
    "label": "Retention",
    "path": [
      "Operations"
    ],
    "group": "Data care",
    "to": "/operations?tab=retention",
    "description": "Rules that archive or retire old records, with undo.",
    "synonyms": [
      "archive old records",
      "cleanup",
      "expire",
      "retire records"
    ]
  },
  {
    "id": "ops:workers:openrouter",
    "label": "OpenRouter",
    "path": [
      "Operations",
      "Workers"
    ],
    "group": "Automation",
    "to": "/operations?tab=workers&show=OpenRouter",
    "description": "AI work through OpenRouter, with a model per task and a cap.",
    "synonyms": [
      "api key",
      "monthly cap",
      "spending cap",
      "model per task"
    ]
  },
  {
    "id": "ops:schedules:deliveries",
    "label": "Wake-up history",
    "path": [
      "Operations",
      "Schedules"
    ],
    "group": "Automation",
    "to": "/operations?tab=schedules&show=Wake-up%20history",
    "description": "Every wake-up your triggers sent, and whether it arrived.",
    "synonyms": [
      "wake deliveries",
      "webhook log",
      "webhook history",
      "did my webhook fire",
      "trigger history",
      "delivery log",
      "wake log",
      "wake-ups"
    ]
  },
  {
    "id": "ops:lab:trial",
    "label": "New trial",
    "path": [
      "Operations",
      "Model Lab"
    ],
    "group": "Quality",
    "to": "/operations?tab=lab&lab=trials&show=New%20trial",
    "description": "Run recent work through other models and compare the results.",
    "synonyms": [
      "start a trial",
      "run a trial",
      "try another model"
    ]
  },
  {
    "id": "ops:lab:trials",
    "label": "Trials",
    "path": [
      "Operations",
      "Model Lab"
    ],
    "group": "Quality",
    "to": "/operations?tab=lab&lab=trials&show=Trials",
    "description": "The trials you ran, each with how the other model did.",
    "synonyms": [
      "past trials",
      "trial results"
    ]
  },
  {
    "id": "commit:done",
    "label": "Done and dropped",
    "path": [
      "Commitments"
    ],
    "group": null,
    "to": "/commitments?tab=done",
    "description": "Commitments kept or let go.",
    "synonyms": [
      "done",
      "dropped",
      "closed",
      "completed",
      "finished"
    ]
  },
  {
    "id": "commit:decisions",
    "label": "Decisions",
    "path": [
      "Commitments"
    ],
    "group": null,
    "to": "/commitments?tab=decisions",
    "description": "What was decided and why, each with the words it came from.",
    "synonyms": [
      "decision log",
      "decided",
      "why we decided"
    ]
  },
  {
    "id": "ask:pack",
    "label": "Context pack",
    "path": [
      "Ask"
    ],
    "group": null,
    "to": "/ask?mode=pack",
    "description": "Preview what an app or bot gets when it asks for context.",
    "synonyms": [
      "context",
      "preview context",
      "what bots see"
    ]
  },
  {
    "id": "review:bots",
    "label": "Bot saves",
    "path": [
      "Review"
    ],
    "group": null,
    "to": "/review?lane=bots",
    "description": "What your bots saved, waiting for you to confirm.",
    "synonyms": [
      "bot inbox",
      "bot saves"
    ]
  },
  {
    "id": "review:ai",
    "label": "AI-written",
    "path": [
      "Review"
    ],
    "group": null,
    "to": "/review?lane=ai",
    "description": "Summaries, briefs and answers written by ChatGPT or other apps.",
    "synonyms": [
      "ai written",
      "summaries to review"
    ]
  },
  {
    "id": "review:sources",
    "label": "Sources",
    "path": [
      "Review"
    ],
    "group": null,
    "to": "/review?lane=sources",
    "description": "Collected and imported records not yet confirmed.",
    "synonyms": [
      "unconfirmed",
      "unconfirmed sources"
    ]
  },
  {
    "id": "review:conflicts",
    "label": "Contradictions",
    "path": [
      "Review"
    ],
    "group": null,
    "to": "/review?lane=conflicts",
    "description": "Records found contradicting each other.",
    "synonyms": [
      "conflicts",
      "contradicting"
    ]
  },
  {
    "id": "review:duplicates",
    "label": "Duplicates",
    "path": [
      "Review"
    ],
    "group": null,
    "to": "/review?lane=duplicates",
    "description": "Records that say the same thing: merge them or keep both.",
    "synonyms": [
      "merge duplicates",
      "dedupe",
      "same records"
    ]
  },
  {
    "id": "review:suggestions",
    "label": "Suggestions",
    "path": [
      "Review"
    ],
    "group": null,
    "to": "/review?lane=suggestions",
    "description": "Tags, projects and links that apps and bots suggested.",
    "synonyms": [
      "suggested tags",
      "proposals"
    ]
  },
  {
    "id": "review:lessons",
    "label": "Lessons",
    "path": [
      "Review"
    ],
    "group": null,
    "to": "/review?lane=lessons",
    "description": "What your corrections teach; adopt one to keep it as a memory record.",
    "synonyms": [
      "corrections",
      "learn"
    ]
  },
  {
    "id": "review:upkeep",
    "label": "Maintenance",
    "path": [
      "Review"
    ],
    "group": null,
    "to": "/review?lane=upkeep",
    "description": "Broken links, out-of-date summaries, unanswered questions and more.",
    "synonyms": [
      "upkeep",
      "stale summaries"
    ]
  },
  {
    "id": "import:files",
    "label": "Files and folders",
    "path": [
      "Import"
    ],
    "group": null,
    "to": "/import?show=Files%20and%20folders",
    "description": "Upload documents: Markdown, Word, PDF, CSV and more.",
    "synonyms": [
      "upload files",
      "pdf",
      "word",
      "drag and drop",
      "folder"
    ]
  },
  {
    "id": "import:export",
    "label": "ChatGPT or Claude.ai export",
    "path": [
      "Import"
    ],
    "group": null,
    "to": "/import?show=ChatGPT%20or%20Claude.ai%20data%20export",
    "description": "Bring in your ChatGPT or Claude.ai history.",
    "synonyms": [
      "chatgpt history",
      "claude history",
      "conversations",
      "data export"
    ]
  },
  {
    "id": "import:google",
    "label": "Google: Gmail, Drive and Calendar",
    "path": [
      "Import"
    ],
    "group": null,
    "to": "/import?show=Google%3A%20Gmail%2C%20Drive%20and%20Calendar",
    "description": "Collect Gmail, Drive files and Calendar events.",
    "synonyms": [
      "gmail",
      "drive",
      "google drive",
      "calendar",
      "connect google",
      "email"
    ]
  },
  {
    "id": "import:github",
    "label": "GitHub",
    "path": [
      "Import"
    ],
    "group": null,
    "to": "/import?show=GitHub",
    "description": "Collect issues and pull requests from repositories you choose.",
    "synonyms": [
      "connect github",
      "repo",
      "repositories",
      "git",
      "issues",
      "pull requests"
    ]
  },
  {
    "id": "import:capture",
    "label": "Quick capture",
    "path": [
      "Import"
    ],
    "group": null,
    "to": "/import?show=Quick%20capture",
    "description": "Save a web page or selection with the bookmarklet.",
    "synonyms": [
      "clipper",
      "bookmarklet",
      "save a page",
      "web page"
    ]
  },
  {
    "id": "import:package",
    "label": "TensorBank package",
    "path": [
      "Import"
    ],
    "group": null,
    "to": "/import?show=A%20TensorBank%20package",
    "description": "Bring in a bank exported from another TensorBank.",
    "synonyms": [
      "package",
      "import package",
      "migrate"
    ]
  },
  {
    "id": "settings:pause",
    "label": "Pause",
    "path": [
      "Settings"
    ],
    "group": null,
    "to": "/settings?show=Pause",
    "description": "Pause automatic collection or AI work, and resume it.",
    "synonyms": [
      "pause collection",
      "pause ai",
      "resume",
      "stop"
    ]
  },
  {
    "id": "settings:freshness",
    "label": "Freshness",
    "path": [
      "Settings"
    ],
    "group": null,
    "to": "/settings?show=Freshness",
    "description": "How search treats older records.",
    "synonyms": [
      "older records",
      "stale",
      "decay",
      "ranking"
    ]
  },
  {
    "id": "settings:briefs",
    "label": "Project briefs",
    "path": [
      "Settings"
    ],
    "group": null,
    "to": "/settings?show=Project%20briefs",
    "description": "Whether bots read only the briefs you accepted.",
    "synonyms": [
      "brief settings",
      "accepted briefs"
    ]
  },
  {
    "id": "settings:providers",
    "label": "Providers and usage",
    "path": [
      "Settings"
    ],
    "group": null,
    "to": "/settings?show=Providers%20and%20usage",
    "description": "The AI providers in use, and what they cost this month.",
    "synonyms": [
      "usage",
      "costs",
      "spend",
      "billing",
      "embeddings"
    ]
  },
  {
    "id": "settings:backups",
    "label": "Backups",
    "path": [
      "Settings"
    ],
    "group": null,
    "to": "/settings?show=Backups",
    "description": "A summary; the full view is Operations › Data care › Backups and restore.",
    "synonyms": [
      "backup summary"
    ]
  },
  {
    "id": "settings:deletions",
    "label": "Deletions",
    "path": [
      "Settings"
    ],
    "group": null,
    "to": "/settings?show=Deletions",
    "description": "Records you deleted, and stopping a source from sending one again.",
    "synonyms": [
      "deleted records",
      "undelete",
      "blocked"
    ]
  }
];
