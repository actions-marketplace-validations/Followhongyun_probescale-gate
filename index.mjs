#!/usr/bin/env node
/**
 * ProbeScale Zero-Intrusion Release Gate Action (Node 20, zero dependencies).
 *
 * Strictly 100% Read-Only by Design:
 * - ProbeScale servers NEVER receive repository access, source code, or GITHUB_TOKEN.
 * - Only the target Preview/Production URL is probed externally.
 * - Optional PR comments are posted directly by this runner via local GITHUB_TOKEN.
 */

import { appendFileSync, readFileSync } from 'node:fs'

function getInput(name, fallback = '') {
  const key = `INPUT_${name.replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase()}`
  const dashKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`
  return (process.env[dashKey] ?? process.env[key] ?? fallback).trim()
}

function setOutput(name, value) {
  const outFile = process.env.GITHUB_OUTPUT
  if (!outFile) return
  appendFileSync(outFile, `${name}=${String(value).replace(/\r?\n/g, ' ')}\n`)
}

function appendSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY
  if (!summaryFile || !markdown) return
  appendFileSync(summaryFile, `${markdown}\n`)
}

function detectPrNumber() {
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (!eventPath) return ''
  try {
    const evt = JSON.parse(readFileSync(eventPath, 'utf8'))
    if (evt?.pull_request?.number) return String(evt.pull_request.number)
    if (evt?.issue?.number && evt?.issue?.pull_request) return String(evt.issue.number)
  } catch {
    // ignore
  }
  return ''
}

async function upsertPrComment(githubToken, prNumber, projectSlug, body) {
  const repo = process.env.GITHUB_REPOSITORY
  if (!githubToken || !prNumber || !repo || !body) return
  const marker = `<!-- probescale-release-gate:${projectSlug} -->`
  const apiBase = process.env.GITHUB_API_URL || 'https://api.github.com'
  const headers = {
    Authorization: `Bearer ${githubToken}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'probescale-release-gate-action/1.0',
  }

  try {
    const listResp = await fetch(`${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=50`, {
      headers,
    })
    let existingId = null
    if (listResp.ok) {
      const comments = await listResp.json()
      const hit = Array.isArray(comments)
        ? comments.find((c) => typeof c?.body === 'string' && c.body.includes(marker))
        : null
      if (hit?.id) existingId = hit.id
    }

    if (existingId) {
      await fetch(`${apiBase}/repos/${repo}/issues/comments/${existingId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ body }),
      })
    } else {
      await fetch(`${apiBase}/repos/${repo}/issues/${prNumber}/comments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ body }),
      })
    }
  } catch (err) {
    console.warn(`[probescale-gate] Warning: failed to post PR comment: ${err?.message || err}`)
  }
}

async function main() {
  const apiKey = getInput('api-key')
  const projectSlug = getInput('project-slug')
  const targetUrl = getInput('url')
  const rawUrls = getInput('urls')
  const urls = rawUrls
    ? rawUrls
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : []
  const mode = (getInput('mode', 'preview') || 'preview').toLowerCase()
  const apiBase = getInput('api-base', 'https://api.probescale.com').replace(/\/$/, '')
  const DEFAULT_FAIL_ON =
    'soft-404,accidental-noindex,ai-bot-block,llms-txt-fake-html,empty-ssr,http-error,mcp-breaking,csp-hash-mismatch'
  const rawFailOn = getInput('fail-on')
  const browserCheck = getInput('browser-check', 'false').toLowerCase() === 'true'
  const parsedFailOn = rawFailOn
    ? rawFailOn
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : []
  let failOn
  if (!rawFailOn || (rawFailOn === DEFAULT_FAIL_ON && !browserCheck)) {
    failOn = undefined
  } else {
    const list = parsedFailOn.length > 0 ? [...parsedFailOn] : DEFAULT_FAIL_ON.split(',')
    if (browserCheck && !list.includes('browser-runtime-error')) {
      list.push('browser-runtime-error')
    }
    failOn = list.join(',')
  }
  const commentPr = getInput('comment-pr', 'true').toLowerCase() !== 'false'
  const githubToken = getInput('github-token') || process.env.GITHUB_TOKEN || ''

  if (!apiKey) {
    console.error('::error::ProbeScale api-key input is required')
    process.exit(1)
  }
  if (!projectSlug) {
    console.error('::error::ProbeScale project-slug input is required')
    process.exit(1)
  }
  if (!targetUrl && urls.length === 0) {
    console.error('::error::ProbeScale url or urls input is required')
    process.exit(1)
  }

  const primaryUrl = targetUrl || urls[0]
  const gitSha = (process.env.GITHUB_SHA || 'ci').slice(0, 40)
  const branch = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || ''
  const prNumber = detectPrNumber()

  const payload = {
    project_slug: projectSlug,
    git_sha: gitSha,
    branch,
    pr_number: prNumber || undefined,
    mode: mode === 'production' ? 'production' : 'preview',
    preview_url: mode === 'preview' ? primaryUrl : undefined,
    deploy_url: primaryUrl,
    urls: urls.length > 0 ? urls : undefined,
    browser_check: browserCheck,
    fail_on: failOn,
    trigger_source: 'action',
    strict: false,
  }

  console.log(
    `[probescale-gate] Probing ${primaryUrl}${urls.length > 1 ? ` (+${urls.length - 1} route(s))` : ''} (project=${projectSlug}, mode=${payload.mode}, browser=${browserCheck})...`,
  )

  const resp = await fetch(`${apiBase}/api/v1/deploy-gates/trigger`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'probescale-release-gate-action/1.0',
    },
    body: JSON.stringify(payload),
  })

  const data = await resp.json().catch(() => ({}))
  if (!resp.ok && resp.status !== 422) {
    console.error(`::error::ProbeScale API returned HTTP ${resp.status}: ${data?.error || 'unknown error'}`)
    process.exit(1)
  }

  const gate = data?.gate || {}
  const verdict = gate.verdict || (gate.status === 'passed' ? 'passed' : 'failed')
  const blocking = Array.isArray(gate.blocking_failures) ? gate.blocking_failures : []
  const warnings = Array.isArray(gate.warnings) ? gate.warnings : []

  setOutput('verdict', verdict)
  setOutput('gate-id', gate.id || '')
  setOutput('checks-failed', gate.checks_failed ?? 0)
  setOutput('blocking-count', blocking.length)

  if (gate.pr_comment_markdown) {
    appendSummary(gate.pr_comment_markdown)
    if (commentPr && prNumber && githubToken) {
      await upsertPrComment(githubToken, prNumber, projectSlug, gate.pr_comment_markdown)
    }
  }

  console.log(`[probescale-gate] Verdict: ${verdict.toUpperCase()} — ${gate.summary || ''}`)
  for (const w of warnings) {
    console.log(`::warning::[${w.rule_id}] ${w.summary} (${w.url})`)
  }
  for (const b of blocking) {
    console.log(`::error::[${b.rule_id}] ${b.summary} (${b.url}) — ${b.evidence}`)
  }

  if (verdict === 'failed') {
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(`::error::ProbeScale Release Gate crashed: ${err?.message || err}`)
  process.exit(1)
})
