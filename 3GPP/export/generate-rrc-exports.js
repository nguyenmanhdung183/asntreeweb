import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptDir, '..', '..')
const sourcePdf = path.resolve(
  projectRoot,
  process.argv[2] || '3GPP/PDF/ts_138331v170000p.pdf',
)
const exportDir = scriptDir
const existingDataDir = path.join(projectRoot, 'public', 'data')
const maxNodesPerMessage = 30000

function extractText(items) {
  return items
    .map(({ str }) => str)
    .filter((str) => {
      const text = str.trim()
      return text !== 'ETSI' &&
        !/^(?:ETSI\s+){1,2}TS\s+13[68]\b/i.test(text) &&
        !/^(?:331|413|473)\s+V\d+\.\d+\.\d+\b/i.test(text) &&
        !/^3GPP\s+TS\b/i.test(text) &&
        !/^(?:ver(?:sion)?|sion)\s+[\d.]+\s+Release\s+\d+\b/i.test(text) &&
        !/^\d+(?:\.\d+)+\s+Release\s+\d+\b/i.test(text)
    })
    .filter(Boolean)
    .join(' ')
    .replace(/([A-Za-z0-9])-\s+([A-Za-z])/g, '$1-$2')
}

function stripPageHeader(text, pageNumber) {
  const pageHeaderResidue = (number) => new RegExp(
    `(?:\\(?\\s*\\d{4}\\s*[-–]\\s*\\d{1,2}\\s*\\)?\\s+|[-–]\\s*\\d{1,2}\\)\\s+)${number}\\b`,
    'g',
  )

  return text
    .replace(/(?:ETSI\s+){1,2}TS\s+13[68]\s+(?:331|413|4\s*73)\s+V[\d.]+(?:\s*\([^)]*\))?(?:\s+\d+)?/gi, ' ')
    .replace(pageHeaderResidue(pageNumber), ' ')
    .replace(pageHeaderResidue(pageNumber - 1), ' ')
    .replace(/3GPP\s+TS\s+3[68]\.(?:331|413|473)\s+version\s+[\d.]+\s+Release\s+\d+/gi, ' ')
    .replace(/\bETSI\b/g, ' ')
}

function displayType(expression) {
  const normalized = expression.trim()
  const primitive = normalized.match(/^(OCTET STRING|BIT STRING|CHARACTER STRING|IA5String|VisibleString|PrintableString|UTF8String|NumericString|INTEGER|ENUMERATED|BOOLEAN|NULL|REAL)\b/i)
  if (primitive) return primitive[1]
  if (/^SEQUENCE\b/i.test(normalized)) return 'SEQUENCE'
  if (/^CHOICE\b/i.test(normalized)) return 'CHOICE'
  return normalized.match(/^([A-Za-z][A-Za-z0-9-]*)\b/)?.[1] || normalized
}

function sequenceOfItemExpression(expression) {
  let remainder = expression.trim().replace(/^SEQUENCE\b/i, '').trim()
  if (remainder.startsWith('(')) {
    let depth = 0
    let closingIndex = -1
    for (let index = 0; index < remainder.length; index += 1) {
      if (remainder[index] === '(') depth += 1
      else if (remainder[index] === ')') {
        depth -= 1
        if (depth === 0) {
          closingIndex = index
          break
        }
      }
    }
    if (closingIndex < 0) return null
    remainder = remainder.slice(closingIndex + 1).trim()
  }

  const item = remainder.match(/^OF\b([\s\S]*)$/i)?.[1]?.trim()
  if (!item) return null

  if (/^(SEQUENCE|CHOICE|ENUMERATED|BIT STRING|OCTET STRING)\b/i.test(item)) {
    const openingIndex = item.indexOf('{')
    if (openingIndex < 0) return item.split(/\s+/)[0]
    const closingIndex = matchingBrace(item, openingIndex)
    return closingIndex < 0 ? item : item.slice(0, closingIndex + 1).trim()
  }

  const reference = item.match(/^[A-Za-z][A-Za-z0-9-]*/)
  return reference ? item : null
}

function splitTopLevel(value) {
  const parts = []
  let start = 0
  let braces = 0
  let parentheses = 0
  let brackets = 0
  let quoted = false

  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (character === '"') quoted = !quoted
    if (quoted) continue

    if (character === '{') braces += 1
    else if (character === '}') braces = Math.max(0, braces - 1)
    else if (character === '(') parentheses += 1
    else if (character === ')') parentheses = Math.max(0, parentheses - 1)
    else if (character === '[') brackets += 1
    else if (character === ']') brackets = Math.max(0, brackets - 1)
    else if (character === ',' && !braces && !parentheses && !brackets) {
      parts.push(value.slice(start, index).trim())
      start = index + 1
    }
  }

  const last = value.slice(start).trim()
  if (last) parts.push(last)
  return parts
}

function matchingBrace(value, openingIndex) {
  let depth = 0
  for (let index = openingIndex; index < value.length; index += 1) {
    if (value[index] === '{') depth += 1
    else if (value[index] === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function classifyType(expression, definitions) {
  const normalized = expression.trim()
  if (/^(?:ProtocolIE-(?:Container|SingleContainer)|ProtocolExtensionContainer)\b/i.test(normalized)) {
    return 'IE-LIST'
  }
  if (/^ENUMERATED\b/i.test(normalized)) return 'ENUMERATED'
  if (/^SEQUENCE\b/i.test(normalized)) {
    return sequenceOfItemExpression(normalized) ? 'SEQUENCE-OF' : 'SEQUENCE'
  }
  if (/^CHOICE\b/i.test(normalized)) return 'CHOICE'

  const reference = normalized.match(/^([A-Za-z][A-Za-z0-9-]*)\b/)
  if (reference && definitions.has(reference[1])) {
    const resolved = definitions.get(reference[1])
    if (/^ENUMERATED\b/i.test(resolved)) return 'ENUMERATED'
    if (/^SEQUENCE\b/i.test(resolved)) {
      return sequenceOfItemExpression(resolved) ? 'SEQUENCE-OF' : 'SEQUENCE'
    }
    if (/^CHOICE\b/i.test(resolved)) return 'CHOICE'
  }
  return 'PRIMITIVE'
}

function enumeratedValues(expression) {
  const openingIndex = expression.indexOf('{')
  if (openingIndex < 0) return null
  const closingIndex = matchingBrace(expression, openingIndex)
  if (closingIndex < 0) return null

  const values = []
  for (const rawValue of splitTopLevel(expression.slice(openingIndex + 1, closingIndex))) {
    const value = rawValue.replace(/\[\[([\s\S]*?)\]\]/g, '$1').trim()
    if (!value) continue
    if (value === '...' || value.startsWith('...')) {
      values.push({ name: '...', extension: true })
      continue
    }

    const name = value.match(/^([A-Za-z][A-Za-z0-9-]*)(?:\s*\([^)]*\))?$/)?.[1]
    if (name) values.push({ name, extension: false })
  }
  return values
}

function definitionMembers(expression) {
  const kindMatch = expression.match(/\b(SEQUENCE|CHOICE)\b/i)
  if (!kindMatch) return null

  const openingIndex = expression.indexOf('{', kindMatch.index + kindMatch[0].length)
  if (openingIndex < 0) return null
  const closingIndex = matchingBrace(expression, openingIndex)
  if (closingIndex < 0) return null

  return {
    kind: kindMatch[1].toUpperCase(),
    body: expression.slice(openingIndex + 1, closingIndex),
  }
}

function collectDefinitions(asnText) {
  const matches = [...asnText.matchAll(/\b([A-Za-z][A-Za-z0-9-]*)\s*::=/g)]
  const definitions = new Map()

  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]
    const end = matches[index + 1]?.index ?? asnText.length
    const body = asnText.slice(match.index + match[0].length, end)
      .replace(/--[^,}]*?(?=,|}|$)/g, ' ')
      .trim()
    if (body) definitions.set(match[1], body)
  }
  return definitions
}

function collectProtocolIESets(asnText) {
  const sets = new Map()
  const setPattern = /\b([A-Za-z][A-Za-z0-9-]*)\s+(?:S1AP|NGAP|F1AP)-PROTOCOL-(?:IES|EXTENSION)\s*::=\s*\{/gi
  let match

  while ((match = setPattern.exec(asnText))) {
    const openingIndex = setPattern.lastIndex - 1
    const closingIndex = matchingBrace(asnText, openingIndex)
    if (closingIndex < 0) continue

    const entries = []
    const body = asnText.slice(openingIndex + 1, closingIndex)
    let entryStart = 0
    while (entryStart < body.length) {
      const entryOpening = body.indexOf('{', entryStart)
      if (entryOpening < 0) break
      const entryClosing = matchingBrace(body, entryOpening)
      if (entryClosing < 0) break
      const entry = body.slice(entryOpening + 1, entryClosing)
      entryStart = entryClosing + 1
      if (!/^\s*ID\b/i.test(entry)) continue

      const type = entry.match(/\bTYPE\s+([\s\S]*?)\s+PRESENCE\s+(?:mandatory|optional)\b/i)?.[1]?.trim()
      if (!type) continue
      const presence = entry.match(/\bPRESENCE\s+(mandatory|optional)/i)?.[1]
      entries.push({ type, presence: presence?.toLowerCase() === 'optional' ? 'O' : 'M' })
    }

    sets.set(match[1], { entries, extensible: /\.\.\./.test(body) })
    setPattern.lastIndex = closingIndex + 1
  }

  return sets
}

function collectProtocolMessageRoots(definitions, protocolIESets) {
  const roots = []
  for (const [typeName, expression] of definitions) {
    if (!/^SEQUENCE\b/i.test(expression)) continue
    const members = definitionMembers(expression)
    if (!members) continue
    const protocolIEs = splitTopLevel(members.body)
      .map(parseMember)
      .find((member) => member?.name === 'protocolIEs')
    if (!protocolIEs || !/^ProtocolIE-Container\b/i.test(protocolIEs.expression)) continue
    const ieSet = protocolIEs.expression.match(
      /\{\s*\{\s*([A-Za-z][A-Za-z0-9-]*)\s*\}\s*\}/i,
    )?.[1]
    if (ieSet && protocolIESets.get(ieSet)?.entries.length) roots.push(typeName)
  }
  return roots
}

function extractAsnSections(pdfText) {
  return [...pdfText.matchAll(/--\s*ASN1START(?:\s*--)?([\s\S]*?)--\s*ASN1STOP(?:\s*--)?/gi)]
    .map((match) => match[1])
    .join('\n')
}

function collectMessageRoots(asnText, definitions) {
  const roots = new Map()
  const startPattern = /--\s*ASN1START(?:\s*--)?/gi
  let match

  while ((match = startPattern.exec(asnText))) {
    const contentStart = startPattern.lastIndex
    const stopPattern = /--\s*ASN1STOP(?:\s*--)?/gi
    stopPattern.lastIndex = contentStart
    const stopMatch = stopPattern.exec(asnText)
    if (!stopMatch) break

    const block = asnText.slice(contentStart, stopMatch.index)
    const rootType = block.match(/\b([A-Za-z][A-Za-z0-9-]*)\s*::=/)?.[1]
    const precedingText = asnText.slice(Math.max(0, match.index - 100), match.index)
    if (
      rootType &&
      /\bmessage\s*$/i.test(precedingText.trim()) &&
      definitions.has(rootType)
    ) {
      roots.set(rootType, rootType)
    }
    startPattern.lastIndex = stopPattern.lastIndex
  }

  return [...roots.keys()]
}

function parseMember(member) {
  const cleaned = member.replace(/\[\[([\s\S]*?)\]\]/g, '$1').trim()
  if (!cleaned || cleaned === '...' || cleaned.startsWith('...')) return null

  const match = cleaned.match(/^([A-Za-z][A-Za-z0-9-]*)\s+([\s\S]+)$/)
  if (!match) return null

  let expression = match[2].trim()
  const optional = /\bOPTIONAL\b/i.test(expression)
  expression = expression
    .replace(/\bOPTIONAL\b/gi, '')
    .replace(/\bDEFAULT\b[\s\S]*$/i, '')
    .trim()

  return {
    name: match[1],
    expression,
    presence: optional ? 'O' : 'M',
  }
}

function renderMessage(rootType, definitions, protocolIESets = new Map()) {
  let nodeCount = 0
  const lines = []

  function appendNode(name, typeName, expression, presence, pathParts, depth, ancestors) {
    if (nodeCount >= maxNodesPerMessage) return
    nodeCount += 1

    const kind = classifyType(expression, definitions)
    const nodePath = pathParts.join('->')
    lines.push(
      `${'    '.repeat(depth)}${name} : (${typeName}) ---- (${kind}) ---- [${presence}] ----PATH: ${nodePath}`,
    )

    if (kind === 'PRIMITIVE') return

    const typeReference = expression.match(/^([A-Za-z][A-Za-z0-9-]*)\b/)?.[1]
    const resolvedExpression = typeReference && definitions.has(typeReference)
      ? definitions.get(typeReference)
      : expression

    if (kind === 'ENUMERATED') {
      const values = enumeratedValues(resolvedExpression)
      if (!values) throw new Error(`Could not read ENUMERATED values for ${name}`)

      for (const value of values) {
        const valuePath = [...pathParts, value.name]
        lines.push(
          `${'    '.repeat(depth + 1)}${value.name} : (${value.extension ? 'Extension' : 'ENUMERATED-VALUE'}) ---- (${value.extension ? 'EXTENSION-MARKER' : 'ENUMERATED-VALUE'}) ---- [${value.extension ? 'UNK' : 'M'}] ----PATH: ${valuePath.join('->')}`,
        )
        nodeCount += 1
      }
      return
    }

    if (kind === 'SEQUENCE-OF') {
      const itemType = sequenceOfItemExpression(resolvedExpression)
      if (itemType) {
        appendNode('[item]', displayType(itemType), itemType, 'UNK', [...pathParts, '[item]'], depth + 1, ancestors)
      }
      return
    }

    if (kind === 'IE-LIST') {
      const ieSet = expression.match(/\{\s*\{\s*([A-Za-z][A-Za-z0-9-]*)\s*\}\s*\}/)?.[1]
      if (!ieSet) {
        throw new Error(`Could not identify the IE set for ${name} at ${pathParts.join('->')} (${expression})`)
      }
      const setDefinition = protocolIESets.get(ieSet)
      if (!setDefinition) throw new Error(`Could not resolve IE set ${ieSet}`)

      for (const entry of setDefinition.entries) {
        const name = displayType(entry.type)
        appendNode(
          name,
          name,
          entry.type,
          entry.presence,
          [...pathParts, entry.type],
          depth + 1,
          ancestors,
        )
        if (nodeCount >= maxNodesPerMessage) break
      }

      if (setDefinition.extensible) {
        const markerName = '...'
        const markerPath = [...pathParts, markerName]
        lines.push(
          `${'    '.repeat(depth + 1)}${markerName} : (Extension) ---- (EXTENSION-MARKER) ---- [UNK] ----PATH: ${markerPath.join('->')}`,
        )
        nodeCount += 1
      } else if (!setDefinition.entries.length) {
        throw new Error(`IE set ${ieSet} has no entries and no extension marker`)
      }

      return
    }

    const cycleKey = typeReference && definitions.has(typeReference)
      ? typeReference
      : `${depth}:${name}`
    if (ancestors.has(cycleKey)) return

    const members = definitionMembers(resolvedExpression)
    if (!members) return

    const nextAncestors = new Set(ancestors)
    nextAncestors.add(cycleKey)
    for (const rawMember of splitTopLevel(members.body)) {
      const parsed = parseMember(rawMember)
      if (!parsed) continue
      appendNode(
        parsed.name,
        displayType(parsed.expression),
        parsed.expression,
        parsed.presence,
        [...pathParts, parsed.name],
        depth + 1,
        nextAncestors,
      )
      if (nodeCount >= maxNodesPerMessage) break
    }
  }

  const rootExpression = definitions.get(rootType)
  if (!rootExpression) return ''

  appendNode(rootType, rootType, rootExpression, 'UNK', [rootType], 0, new Set())
  if (nodeCount >= maxNodesPerMessage) {
    lines.push(`... truncated after ${maxNodesPerMessage} nodes`)
  }
  return `${lines.join('\n')}\n`
}

async function main() {
  await fs.access(sourcePdf)
  await fs.mkdir(exportDir, { recursive: true })

  const pdfData = new Uint8Array(await fs.readFile(sourcePdf))
  const pdf = await getDocument({ data: pdfData }).promise
  let asnText = ''
  let documentText = ''

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber)
    const content = await page.getTextContent()
    const pageText = content.items.map(({ str }) => str).filter(Boolean).join(' ')
    documentText += `${pageText}\n`
    asnText += `${stripPageHeader(extractText(content.items), pageNumber)}\n`
  }

  const specification = documentText.match(
    /\b3GPP\s+TS\s+(36|38)\.(331|413|473)\s+version\s+([\d.]+)\s+Release\s+(\d+)/i,
  )
  if (!specification) {
    throw new Error('Could not detect a supported 3GPP specification identity and version in the PDF')
  }

  const [, specificationSeries, specificationPart, version, release] = specification
  const specificationNumber = `TS ${specificationSeries}.${specificationPart}`
  const protocolByPart = {
    '36.331': { name: 'LTE RRC', prefix: 'rrc_lte_' },
    '38.331': { name: '5G NR RRC', prefix: 'rrc_' },
    '36.413': { name: 'S1AP', prefix: 'S1AP_' },
    '38.413': { name: 'NGAP', prefix: 'NGAP_' },
    '38.473': { name: 'F1AP', prefix: 'F1AP_' },
  }
  const protocol = protocolByPart[`${specificationSeries}.${specificationPart}`]
  if (!protocol) throw new Error(`Unsupported specification ${specificationNumber}`)

  let asnSource = asnText
  if (protocol.name === 'S1AP') {
    const moduleStart = asnSource.indexOf('S1AP-PDU-Descriptions')
    if (moduleStart < 0) throw new Error('Could not find the S1AP ASN.1 module in the PDF')
    asnSource = asnSource.slice(moduleStart)
  } else if (protocol.name !== 'LTE RRC' && protocol.name !== '5G NR RRC') {
    asnSource = extractAsnSections(asnText)
  }

  const definitions = collectDefinitions(asnSource)
  const protocolIESets = collectProtocolIESets(asnSource)
  const roots = protocol.name === 'LTE RRC' || protocol.name === '5G NR RRC'
    ? collectMessageRoots(asnText, definitions)
    : collectProtocolMessageRoots(definitions, protocolIESets)
  if (!roots.length) {
    throw new Error(`No ${protocol.name} protocol messages found in ${path.basename(sourcePdf)}`)
  }
  const existingFiles = new Set(
    (await fs.readdir(existingDataDir))
      .filter((name) => name.toLowerCase().endsWith('.txt'))
      .map((name) => name.toLowerCase()),
  )

  let exported = 0
  let skipped = 0

  for (const rootType of roots) {
    const fileName = `${protocol.prefix}${rootType}.txt`
    const outputPath = path.join(exportDir, fileName)
    const existing = existingFiles.has(fileName.toLowerCase())

    if (existing) {
      skipped += 1
      continue
    }

    const tree = renderMessage(rootType, definitions, protocolIESets)
    if (!tree) {
      throw new Error(`Could not render ASN.1 definition for ${rootType}`)
    }
    if (
      protocol.name !== 'LTE RRC' &&
      protocol.name !== '5G NR RRC' &&
      (
        !/^\s+protocolIEs : \([^)]+\) ---- \(IE-LIST\) ---- \[M\]/m.test(tree) ||
        !/^\s{8}(?!\.\.\.)\S.*----PATH:/m.test(tree)
      )
    ) {
      throw new Error(`Rendered ${protocol.name} message ${rootType} is missing its mandatory protocolIEs`)
    }
    await fs.writeFile(outputPath, tree, 'utf8')
    exported += 1
  }

  console.log(
    `Processed ${roots.length} ${protocol.name} messages ` +
    `(${specificationNumber} v${version}, Release ${release}) from ${path.basename(sourcePdf)}: ` +
    `${exported} exported, ${skipped} already present in public/data.`,
  )
}

main().catch((error) => {
  console.error('Failed to generate RRC exports:', error)
  process.exitCode = 1
})
