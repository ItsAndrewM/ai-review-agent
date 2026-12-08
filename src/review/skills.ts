import {
  manifest,
  type ListedSkill,
  type SkillManifest,
  type SkillManifestEntry,
  type SkillManifestResource,
  type SkillResource,
  type SkillResourceInfo,
  type SkillSource,
} from "agents/skills"
import { Type, type Static } from "typebox"
import { Value } from "typebox/value"
import { parse } from "yaml"

export interface SkillFile {
  readonly path: string
  readonly content: string
}

const Metadata = Type.Object({ version: Type.Optional(Type.Union([Type.String(), Type.Number()])) })

const Frontmatter = Type.Object({
  name: Type.String({ pattern: "\\S" }),
  description: Type.String({ pattern: "\\S" }),
  metadata: Type.Optional(Metadata),
})

const DescribedFrontmatter = Type.Object({
  description: Type.String({ pattern: "\\S" }),
  metadata: Type.Optional(Metadata),
})

interface ParsedSkillFile {
  readonly frontmatter: Static<typeof Frontmatter>
  readonly body: string
}

interface SkillHeading {
  readonly name: string
  readonly description: string
  readonly metadata?: Static<typeof Metadata> | undefined
}

type Attribute = readonly [name: string, value: string | undefined]

const SKILL_FILE = "SKILL.md"
const REFERENCES_PREFIX = "references/"
const FRONTMATTER_BLOCK = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/
const utf8 = new TextEncoder()

const byPath = (a: SkillFile, b: SkillFile): number => {
  if (a.path < b.path) return -1
  return a.path > b.path ? 1 : 0
}

const sortedByPath = (files: readonly SkillFile[]): SkillFile[] => [...files].sort(byPath)

const toHex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", utf8.encode(text)))
}

export async function fingerprintOf(files: readonly SkillFile[]): Promise<string> {
  const material = sortedByPath(files)
    .map(({ path, content }) => `${path}\n${content}\n`)
    .join("")
  return sha256Hex(material)
}

const groupByDirectory = (files: readonly SkillFile[]): Map<string, SkillFile[]> => {
  const groups = new Map<string, SkillFile[]>()
  for (const { path, content } of files) {
    const separator = path.indexOf("/")
    if (separator === -1) continue
    const directory = path.slice(0, separator)
    const members = groups.get(directory) ?? []
    members.push({ path: path.slice(separator + 1), content })
    groups.set(directory, members)
  }
  return groups
}

const resourceOf = ({ path, content }: SkillFile): SkillManifestResource => ({
  path,
  kind: path.startsWith(REFERENCES_PREFIX) ? "reference" : "file",
  encoding: "text",
  content,
})

const parseSkillFile = (directory: string, raw: string): ParsedSkillFile => {
  const invalid = `skills/${directory}/${SKILL_FILE}: invalid frontmatter`
  const match = FRONTMATTER_BLOCK.exec(raw)
  if (!match) throw new Error(invalid)
  const [, yamlText = "", body = ""] = match
  let data: unknown
  try {
    data = parse(yamlText)
  } catch (cause) {
    throw new Error(invalid, { cause })
  }
  if (!Value.Check(Frontmatter, data)) throw new Error(invalid)
  return { frontmatter: data, body }
}

const entryFrom = (
  { name, description, metadata }: SkillHeading,
  body: string,
  resources: readonly SkillFile[],
): SkillManifestEntry => {
  const entry = { name: name.trim(), description: description.trim(), body, resources: resources.map(resourceOf) }
  return metadata === undefined ? entry : { ...entry, metadata }
}

const entryOf = (directory: string, skillFile: SkillFile, others: readonly SkillFile[]): SkillManifestEntry => {
  const { frontmatter, body } = parseSkillFile(directory, skillFile.content)
  return entryFrom(frontmatter, body, others)
}

const describedFrontmatter = (yamlText: string): Static<typeof DescribedFrontmatter> | undefined => {
  try {
    const data = parse(yamlText)
    return Value.Check(DescribedFrontmatter, data) ? data : undefined
  } catch {
    return undefined
  }
}

export function describedSkillEntry(
  name: string,
  raw: string,
  resources: readonly SkillFile[],
): SkillManifestEntry | undefined {
  const [, yamlText = "", body = ""] = FRONTMATTER_BLOCK.exec(raw) ?? []
  const described = describedFrontmatter(yamlText)
  return described === undefined ? undefined : entryFrom({ ...described, name }, body, resources)
}

export function buildSkillManifest(files: readonly SkillFile[]): SkillManifest {
  const skills: SkillManifestEntry[] = []
  for (const [directory, members] of groupByDirectory(sortedByPath(files))) {
    const skillFile = members.find(({ path }) => path === SKILL_FILE)
    if (!skillFile) continue
    const others = members.filter(({ path }) => path !== SKILL_FILE)
    skills.push(entryOf(directory, skillFile, others))
  }
  return { id: "builtin", skills }
}

const sizeOf = (definition: SkillManifest, skill: string, path: string): number | undefined => {
  const content = definition.skills
    .find(({ name }) => name.trim() === skill)
    ?.resources?.find((resource) => resource.path === path)?.content
  return content === undefined ? undefined : utf8.encode(content).length
}

const bundledInfo =
  (definition: SkillManifest, skill: string) =>
  ({ mimeType: _mimeType, size: _size, ...info }: SkillResourceInfo): SkillResourceInfo => {
    const size = sizeOf(definition, skill, info.path)
    return size === undefined ? info : { ...info, size }
  }

const bundledResource = (
  definition: SkillManifest,
  skill: string,
  { mimeType: _mimeType, size: _size, ...resource }: SkillResource,
): SkillResource => {
  const size = sizeOf(definition, skill, resource.path)
  return size === undefined ? resource : { ...resource, size }
}

const bundledListing = (definition: SkillManifest, listed: ListedSkill): ListedSkill => ({
  ...listed,
  resources: listed.resources.map(bundledInfo(definition, listed.skill.name)),
})

export function manifestSource(definition: SkillManifest): SkillSource {
  const source = manifest(definition)
  return {
    id: source.id,
    list: async () => {
      const listed = await source.list()
      if (!listed.ok) return listed
      const skills = listed.value.skills.map((skill) => bundledListing(definition, skill))
      return { ok: true, value: { ...listed.value, skills } }
    },
    readResource: async (skill, path) => {
      const read = await source.readResource(skill, path)
      return read.ok ? { ok: true, value: bundledResource(definition, skill, read.value) } : read
    },
  }
}

export async function loadSkill(source: SkillSource, name: string): Promise<ListedSkill> {
  const listed = await source.list()
  if (!listed.ok) throw listed.error
  const found = listed.value.skills.find(({ skill }) => skill.name === name)
  if (found === undefined) throw new Error(`the ${name} skill is missing from the bundle`)
  return found
}

async function readResource(source: SkillSource, listed: ListedSkill, path: string): Promise<SkillResource> {
  const resource = listed.resources.find((candidate) => candidate.path === path)
  if (resource === undefined)
    throw new Error(`the ${listed.skill.name} skill's resource ${path} is missing from the bundle`)
  const read = await source.readResource(listed.skill.name, resource.path)
  if (!read.ok) throw read.error
  return read.value
}

export async function loadResource(source: SkillSource, name: string, path: string): Promise<SkillResource> {
  return readResource(source, await loadSkill(source, name), path)
}

export function loadReferences(source: SkillSource, listed: ListedSkill): Promise<SkillResource[]> {
  const references = listed.resources.filter(({ kind }) => kind === "reference")
  return Promise.all(references.map(({ path }) => readResource(source, listed, path)))
}

const attributes = (pairs: readonly Attribute[]): string =>
  pairs.map(([name, value]) => (value === undefined ? "" : ` ${name}="${value.replaceAll('"', "&quot;")}"`)).join("")

const fileElement = (resource: SkillResourceInfo): string => {
  const size = resource.size === undefined ? undefined : String(resource.size)
  const opening = attributes([
    ["kind", resource.kind],
    ["encoding", resource.encoding],
    ["size", size],
  ])
  return `  <file${opening}>${resource.path}</file>`
}

const describeResource = (resource: SkillResourceInfo): string => {
  const details = [
    resource.kind,
    resource.encoding,
    resource.mimeType,
    resource.size === undefined ? undefined : `${resource.size} bytes`,
  ].filter((detail) => detail !== undefined)
  return `- ${resource.path} (${details.join(", ")})`
}

const resourceElements = (resources: readonly SkillResourceInfo[]): string[] =>
  resources.length === 0 ? [] : ["<skill_resources>", ...resources.map(fileElement), "</skill_resources>"]

const resourceSummary = (resources: readonly SkillResourceInfo[]): string =>
  resources.length === 0
    ? "No bundled resources."
    : ["Bundled resources:", ...resources.map(describeResource)].join("\n")

export function renderActivatedSkill({ skill, resources }: ListedSkill): string {
  const opening = attributes([
    ["name", skill.name],
    ["version", skill.metadata["version"]],
  ])
  return [
    `<skill_content${opening}>`,
    skill.body.trim(),
    ...resourceElements(resources),
    "</skill_content>",
    "",
    resourceSummary(resources),
  ].join("\n")
}

const skillResourceElement = (skillName: string, resource: SkillResource): string => {
  const opening = attributes([
    ["name", skillName],
    ["path", resource.path],
    ["kind", resource.kind],
    ["encoding", resource.encoding],
    ["mimeType", resource.mimeType],
  ])
  return [`<skill_resource${opening}>`, resource.content.trimEnd(), "</skill_resource>"].join("\n")
}

export function renderSkillWithResources(skill: ListedSkill, resources: readonly SkillResource[]): string {
  const elements = resources.map((resource) => skillResourceElement(skill.skill.name, resource))
  return [renderActivatedSkill(skill), ...elements].join("\n\n")
}
