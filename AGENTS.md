# AGENTS.md - Hawiyat Templates Development Guide

This guide is for agentic coding agents working on the Hawiyat Templates repository - a template marketplace for Docker applications.

## Repository Overview

Hawiyat Templates provides 327+ pre-configured Docker templates with a React-based frontend. The system consists of:
- **Frontend**: React 19.2 + TypeScript + Vite with Tailwind CSS and shadcn/ui
- **Template System**: Docker Compose configurations with Hawiyat-specific TOML settings
- **Data Layer**: Centralized `meta.json` with template metadata
- **CI/CD**: Automated validation and preview deployment

## Build / Lint / Test Commands

### Frontend Development (app/ directory)
```bash
cd app
pnpm install              # Install dependencies
pnpm run dev             # Start dev server (http://localhost:5173/)
pnpm run build           # TypeScript check + production build
pnpm run lint            # Run ESLint
pnpm run preview         # Preview production build
```

### Build Process
```bash
# Production build includes:
# 1. TypeScript compilation with project references
# 2. Vite bundling with static copying of blueprints
# 3. Meta.json processing with deduplication
node process-meta.js     # Process and validate meta.json
```

### Running Single Tests
This repository uses validation via GitHub Actions rather than traditional unit tests. To validate changes locally:

```bash
# Manual validation steps:
# 1. Check blueprint folder structure: docker-compose.yml + template.toml + logo
# 2. Validate meta.json structure and required fields
# 3. Ensure all entries have matching folders and logos
# 4. Cross-reference folder names with meta.json IDs
```

## Code Style Guidelines

### TypeScript / React Conventions

**Imports:**
```typescript
// External libraries first
import { create } from "zustand";
import { persist } from "zustand/middleware";

// Internal imports with @/* path alias
import { ModeToggle } from "@/mode-toggle";
import { Button } from "./ui/button";
```

**Component Structure:**
```typescript
// Functional components with TypeScript interfaces
interface Template {
  id: string;
  name: string;
  description: string;
}

const Navigation = () => {
  return (
    <div className="flex sticky top-0 bg-background/80 backdrop-blur-xs z-10">
      {/* JSX content */}
    </div>
  );
};

export default Navigation;
```

**State Management:**
```typescript
// Zustand with TypeScript interfaces and persist middleware
export const useStore = create<TemplateStore>()(
  persist(
    (set) => ({
      templates: [],
      setTemplates: (templates) => set({ templates }),
      // ... other state and actions
    }),
    { name: "template-store" }
  )
);
```

### CSS / Tailwind Conventions

- Use Tailwind utility classes exclusively
- Follow shadcn/ui component patterns
- Implement dark mode support with `dark:` prefixes
- Use semantic class names: `bg-background/80 backdrop-blur-xs`
- Responsive design with `lg:` prefixes

### Template Structure (blueprints/)

**Required Files:**
```
blueprints/[template-name]/
├── docker-compose.yml    # Docker service definition
├── template.toml         # Hawiyat configuration
└── logo.[png|svg|jpg|webp]  # Logo image
```

**template.toml Format:**
```toml
[variables]
main_domain = "${domain}"
postgres_password = "${password:24}"
n8n_encryption_key = "${base64:64}"

[config]
mounts = []

[[config.domains]]
serviceName = "n8n"
port = 5_678
host = "${main_domain}"

[config.env]
N8N_HOST = "${main_domain}"
N8N_PORT = "5678"
```

**Variable Helpers:**
- `${domain}` - Primary domain
- `${username}` - Generated username  
- `${password:N}` - N-character password
- `${base64:N}` - N-character base64 string
- `${random_string:N}` - N-character random string

### JSON Configuration

**meta.json Structure:**
```json
{
  "templates": [
    {
      "id": "template-name",
      "name": "Template Name",
      "description": "Template description",
      "version": "1.0.0",
      "logo": "logo.png",
      "links": {
        "github": "https://github.com/...",
        "website": "https://...",
        "docs": "https://..."
      },
      "tags": ["category", "technology"]
    }
  ]
}
```

### Naming Conventions

**Files/Folders:**
- Blueprint folders: kebab-case (`n8n-with-postgres`)
- Component files: PascalCase (`Navigation.tsx`)
- Utility files: camelCase (`utils.ts`)
- CSS classes: Tailwind utilities only

**Variables/Properties:**
- TypeScript interfaces: PascalCase (`TemplateStore`)
- Object properties: camelCase (`setTemplates`)
- Environment variables: UPPER_SNAKE_CASE (`POSTGRES_USER`)

### Error Handling

**React Components:**
```typescript
// Use try-catch for async operations
const handleCopy = async () => {
  try {
    await copyToClipboard(content);
    toast.success("Copied to clipboard");
  } catch (error) {
    toast.error("Failed to copy");
  }
};
```

**Data Validation:**
- Validate template structure in CI/CD
- Check required fields: id, name, description, version
- Ensure logo files exist for all templates
- Verify folder names match meta.json IDs

## Development Workflow

### Adding New Templates

1. Create blueprint folder with required files
2. Add entry to `meta.json` with metadata
3. Ensure logo file exists and matches specified name
4. Run validation steps manually
5. Test in development environment

### Frontend Development

1. Use Vite dev server with hot reload
2. Follow React 19 patterns (no more need for forwardRef)
3. Use Zustand for state management
4. Implement responsive design with Tailwind
5. Support dark mode throughout application

### Code Quality

- TypeScript strict mode enabled
- Use path aliases (`@/*`) for clean imports
- Follow ESLint configuration
- Validate all templates before committing
- Use semantic versioning for template updates

## Testing and Validation

The repository uses GitHub Actions for comprehensive validation:

1. **Structure Validation**: Ensures required files exist
2. **JSON Validation**: Checks meta.json syntax and required fields  
3. **Cross-Reference Validation**: Verifies folder-name/ID consistency
4. **Logo Validation**: Ensures all templates have logos
5. **Build Validation**: Tests frontend build process

Before committing changes, run the equivalent validations locally to prevent CI failures.

## Common Patterns

**Utility Function (cn helper):**
```typescript
import { type ClassValue, clsx } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
```

**Theme Provider:**
```typescript
// Always wrap app with ThemeProvider for dark mode support
<ThemeProvider attribute="class" defaultTheme="system">
  <App />
</ThemeProvider>
```

**Responsive Layout:**
```typescript
// Mobile-first responsive design
<div className="flex flex-col lg:flex-row gap-4">
  <div className="w-full lg:w-2/3">Main content</div>
  <div className="w-full lg:w-1/3">Sidebar</div>
</div>
```

## Architecture Decisions

- **No Traditional Tests**: Validation handled by CI/CD pipeline
- **Static Site Generation**: Frontend builds static files with copied blueprints
- **Template Variables**: Use helper functions for secure random generation
- **Path Aliases**: `@/*` resolves to `app/src/*` for clean imports
- **State Persistence**: Zustand persist middleware for user preferences
- **Component Library**: shadcn/ui for consistent design system

This architecture ensures fast development, comprehensive validation, and a maintainable codebase for the template marketplace.