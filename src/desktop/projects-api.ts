// PENGUIN: Project and settings routes: memory notes, projects, preferences, trust, search, app state and appearance.
//
//   GET    /api/memory                      list or read a project's notes; PUT saves one
//   POST   /api/memory/import               copy a Markdown file into the notes
//   GET    /api/projects                    list; POST creates
//   PUT    /api/projects/active             switch the active project
//   GET    /api/projects/:id                also PATCH and DELETE; GET and PUT /sources, GET /sessions
//   GET    /api/sources/project             sources of the launch workspace's project; PUT saves them
//   PUT    /api/preferences                 save one kind of desktop setting
//   GET    /api/trust                       trust of a folder; PATCH grants or revokes it
//   GET    /api/trust/review                changed settings of a trusted project; POST approves them
//   GET    /api/permissions                 effective permission policy of a chat or project
//   GET    /api/search                      unified search
//   GET    /api/view-state                  view state of a project; PUT saves it
//   GET    /api/onboarding                  onboarding checklist; PATCH updates it
//   GET    /api/bootstrap                   everything the window needs at start
//   GET    /api/shortcuts                   keyboard shortcuts; PUT saves them
//   GET    /api/wallpaper                   also PUT, PATCH and DELETE; GET /api/wallpaper/image
//
// The server calls each handler at its own place in the route order. Memory drafts (/api/memory/drafts) live in
// memory-drafts-api.ts.
//
// This is the public face. Each part imports only parts above it in this list:
//   projects-api-types.ts     what the routes get from the server (types only)
//   projects-api-settings.ts  preferences, trust and permissions, shortcuts and wallpaper
//   projects-api-projects.ts  projects, their sources and memory notes
//   projects-api-state.ts     search, view state, onboarding and bootstrap
export { handleMemoryRoute, handleProjectRoute, legacyProjectId, normalizeSources, noteRevision, PROJECT_ROUTES,
  projectList } from "./projects-api-projects.js";
export { handleAppearanceRoute, handleTrustRoute, notificationDefaults } from "./projects-api-settings.js";
export { APP_STATE_ROUTES, handleAppStateRoute, ONBOARDING_SCAN } from "./projects-api-state.js";
export type { AppearanceRouteContext, DesktopProject, ProjectRouteContext } from "./projects-api-types.js";
