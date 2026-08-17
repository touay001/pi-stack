# PI Agent Web Search & Fetch Extensions — Design Document

**Version:** 1.0.0  
**Date:** 2026-08-03  
**Status:** Design Phase  

---

## 1. Overview

### 1.1 Purpose
Create two standalone PI agent extensions that provide web search and web fetch capabilities without depending on Ollama or external services running locally.

### 1.2 Goals
- ✅ Provide real-time web search via multiple providers
- ✅ Fetch and extract readable text from web pages
- ✅ Zero external dependencies (Node.js built-ins only)
- ✅ Graceful error handling with clear error messages
- ✅ Configurable via environment variables or config file
- ✅ Support multiple search providers (SerpAPI, Brave, DuckDuckGo)

### 1.3 Non-Goals
- ❌ JavaScript-rendered page support (out of scope for v1)
- ❌ PDF/Excel/content extraction (future enhancement)
- ❌ Caching layer (future enhancement)
- ❌ Authentication/authorization (out of scope)

---

## 2. Architecture

### 2.1 System Diagram

```
┌──────────────────────────────────────────────────────────────┐
│                        PI Agent                              │
│  ┌─────────────────┐          ┌─────────────────┐            │
│  │ web_search      │          │ web_fetch       │            │
│  │ Extension       │          │ Extension       │            │
│  │ (tool_call)     │          │ (tool_call)     │            │
│  └────────┬────────┘          └────────┬────────┘            │
│           │                            │                     │
│           ▼                            ▼                     │
│  ┌─────────────────────────────────────────────────┐         │
│  │              Shared Library (lib/)              │        │
│  │  ┌──────────┐  ┌──────────┐  ┌──────────────┐   │          │
│  │  │ config.ts│  │ http.ts  │  │ types.ts     │   │          │
│  │  └──────────┘  └──────────┘  └──────────────┘   │          │
│  └─────────────────────────────────────────────────┘         │
│           │                            │                     │
│           ▼                            ▼                     │
│  ┌─────────────────┐          ┌─────────────────┐            │
│  │ Search Provider │          │ Target Website  │            │
│  │ (SerpAPI/Brave/ │          │ (HTTP fetch)    │            │
└──────────────────────────────────────────────────────────────┘
```

### 2.2 Component Responsibilities

| Component | Responsibility |
|-----------|----------------|
| `web-search.ts` | Register `web_search` tool, route to provider, format results |
| `web-fetch.ts` | Register `web_fetch` tool, fetch URL, extract text |
| `lib/config.ts` | Provider definitions, default settings, env parsing |
| `lib/http.ts` | HTTP client with retries, timeout, error handling |
| `lib/types.ts` | TypeScript interfaces for search/fetch results |

### 2.3 Data Flow

**Web Search Flow:**
```
User Query → PI Agent → web_search tool
  → Extension validates params
  → Routes to selected provider
  → Provider fetches results
  → Extension normalizes & formats
  → Returns to PI Agent → User
```

**Web Fetch Flow:**
```
User URL → PI Agent → web_fetch tool
  → Extension validates URL
  → Fetches HTML
  → Extracts text content
  → Extracts links
  → Returns formatted result
  → PI Agent → User
```

---

## 3. Extension API Contract

### 3.1 Tool: `web_search`

**Input Parameters:**
```typescript
{
  query: string;                    // Search query (required)
  max_results?: number;             // Max results to return (default: 5, max: 20)
  provider?: "serpapi" | "brave" | "duckduckgo";  // Provider name (default: "serpapi")
}
```

**Output Format:**
```typescript
{
  content: [{ type: "text", text: string }],  // Formatted results
  details: {
    results: Array<{
      title: string;
      url: string;
      snippet: string;
      position: number;
    }>;
    provider: string;
    totalResults?: number;
  }
}
```

**Formatted Text Example:**
```
Search Results (provider: serpapi, 5 results):

1. [Title]
   URL: https://example.com
   Snippet: This is a search result snippet...

2. [Title]
   URL: https://example.org
   Snippet: Another result...
```

### 3.2 Tool: `web_fetch`

**Input Parameters:**
```typescript
{
  url: string;                              // URL to fetch (required)
  max_content_length?: number;              // Max content length in chars (default: 10000)
}
```

**Output Format:**
```typescript
{
  content: [{ type: "text", text: string }],  // Formatted content
  details: {
    title: string;
    wordCount: number;
    linkCount: number;
    links: string[];
  }
}
```

**Formatted Text Example:**
```
Title: Example Page Title

Content:
This is the extracted text content from the webpage.
It contains the main body text without scripts or styles.
...

Links found (5):
  - https://example.com/link1
  - https://example.com/link2
  ...

Word count: 1,234
```

---

## 4. Provider Specifications

### 4.1 SerpAPI

| Property | Value |
|----------|-------|
| Base URL | `https://serpapi.com/search` |
| Auth | API key (query param) |
| Response Format | JSON |
| Free Tier | 100 searches/month |
| Cost | $50/month after free tier |

**API Endpoint:**
```
GET https://serpapi.com/search?engine=google&q={query}&api_key={key}&num={max_results}
```

**Response Structure:**
```json
{
  "organic_results": [
    {
      "position": 1,
      "title": "Page Title",
      "link": "https://example.com",
      "snippet": "Description text..."
    }
  ]
}
```

### 4.2 Brave Search

| Property | Value |
|----------|-------|
| Base URL | `https://api.search.brave.com/res/v1/web/search` |
| Auth | API key (header) |
| Response Format | JSON |
| Free Tier | 2,000 queries/month |
| Cost | Pay-as-you-go after free tier |

**API Endpoint:**
```
GET https://api.search.brave.com/res/v1/web/search?q={query}&count={max_results}
Headers: X-Subscription-Token: {key}
```

**Response Structure:**
```json
{
  "web": {
    "results": [
      {
        "title": "Page Title",
        "url": "https://example.com",
        "description": "Description text..."
      }
    ]
  }
}
```

### 4.3 DuckDuckGo (No API Key)

| Property | Value |
|----------|-------|
| Base URL | `https://html.duckduckgo.com/html/` |
| Auth | None |
| Response Format | HTML |
| Free Tier | Unlimited |
| Cost | Free |

**API Endpoint:**
```
POST https://html.duckduckgo.com/html/
Form Data: q={query}
```

**Response Structure:** HTML with results in `<div class="result__snippet">`

**Extraction Logic:**
- Parse HTML with regex
- Extract `.result__title` → title + link
- Extract `.result__snippet` → snippet
- Extract position from `.result__number`

---

## 5. Pseudocode

### 5.1 Web Search Extension (`web-search.ts`)

```
FUNCTION webSearchExtension(pi: ExtensionAPI):
    // Load configuration
    config ← loadConfig()
    
    // Register the web_search tool
    pi.registerTool({
        name: "web_search",
        label: "Web Search",
        description: "Search the web using multiple providers",
        parameters: {
            query: STRING (required),
            max_results: NUMBER (optional, default 5),
            provider: STRING (optional, default "serpapi")
        },
        execute: FUNCTION(params, signal):
            // Validate inputs
            IF params.query IS EMPTY:
                THROW Error("Query cannot be empty")
            
            maxResults ← params.max_results OR config.defaultMaxResults
            providerName ← params.provider OR config.defaultProvider
            
            // Select provider
            provider ← getProvider(providerName)
            IF provider IS NULL:
                THROW Error("Unknown provider: {providerName}")
            
            // Check API key if required
            IF provider.requiresKey AND config.apiKey IS EMPTY:
                THROW Error("API key required for {providerName}. Set SERPAPI_KEY or BRAVE_API_KEY")
            
            // Execute search
            TRY:
                rawResults ← provider.search({
                    query: params.query,
                    maxResults: maxResults,
                    apiKey: config.apiKey
                })
                
                // Normalize results
                normalizedResults ← normalizeResults(rawResults, provider.name)
                
                // Format output
                formattedText ← formatSearchResults(normalizedResults, provider.name)
                
                RETURN {
                    content: [{ type: "text", text: formattedText }],
                    details: {
                        results: normalizedResults,
                        provider: provider.name,
                        totalResults: normalizedResults.length
                    }
                }
            CATCH Error AS e:
                THROW Error("Search failed: {e.message}")
    })
END FUNCTION


FUNCTION getProvider(name: string): Provider | NULL:
    SWITCH name:
        CASE "serpapi": RETURN SerpAPIProvider
        CASE "brave": RETURN BraveProvider
        CASE "duckduckgo": RETURN DuckDuckGoProvider
        DEFAULT: RETURN NULL
END FUNCTION


FUNCTION normalizeResults(rawResults: Array, providerName: string): Array<SearchResult>:
    results ← []
    
    FOR EACH rawResult IN rawResults:
        result ← {
            title: sanitize(rawResult.title),
            url: cleanUrl(rawResult.url),
            snippet: truncate(rawResult.snippet, 200),
            position: rawResult.position OR results.length + 1
        }
        results.ADD(result)
    
    RETURN results
END FUNCTION


FUNCTION formatSearchResults(results: Array<SearchResult>, provider: string): STRING:
    lines ← []
    lines.ADD("Search Results (provider: {provider}, {results.length} results):")
    lines.ADD("")
    
    FOR i FROM 0 TO results.length - 1:
        r ← results[i]
        lines.ADD("{i+1}. {r.title}")
        lines.Add("   URL: {r.url}")
        lines.Add("   {r.snippet}")
        lines.Add("")
    
    RETURN lines.JOIN("\n")
END FUNCTION
```

### 5.2 Web Fetch Extension (`web-fetch.ts`)

```
FUNCTION webFetchExtension(pi: ExtensionAPI):
    // Load configuration
    config ← loadConfig()
    
    // Register the web_fetch tool
    pi.registerTool({
        name: "web_fetch",
        label: "Web Fetch",
        description: "Fetch and extract text content from a URL",
        parameters: {
            url: STRING (required),
            max_content_length: NUMBER (optional, default 10000)
        },
        execute: FUNCTION(params, signal):
            // Validate URL
            IF params.url IS EMPTY:
                THROW Error("URL cannot be empty")
            
            parsedUrl ← parseUrl(params.url)
            IF parsedUrl IS NULL:
                THROW Error("Invalid URL format")
            
            // Check for unsupported file types
            IF isUnsupportedFileType(parsedUrl.pathname):
                THROW Error("Unsupported file type. Only HTML pages are supported.")
            
            // Fetch the page
            TRY:
                html ← fetchHtml(parsedUrl.href, signal)
                
                // Extract content
                title ← extractTitle(html)
                content ← extractTextContent(html, config.maxContentLength)
                links ← extractLinks(html)
                
                // Calculate metrics
                wordCount ← countWords(content)
                
                // Format output
                formattedText ← formatFetchResult({
                    title: title,
                    content: content,
                    links: links,
                    wordCount: wordCount
                })
                
                RETURN {
                    content: [{ type: "text", text: formattedText }],
                    details: {
                        title: title,
                        wordCount: wordCount,
                        linkCount: links.length,
                        links: links
                    }
                }
            CATCH Error AS e:
                IF e.includes("ECONNREFUSED"):
                    THROW Error("Could not connect to host. Check if the site is reachable.")
                IF e.includes("404"):
                    THROW Error("Page not found (404)")
                IF e.includes("403"):
                    THROW Error("Access denied (403). The site may block automated fetches.")
                THROW Error("Fetch failed: {e.message}")
    })
END FUNCTION


FUNCTION fetchHtml(url: string, signal: AbortSignal): STRING:
    // Use Node.js fetch with timeout
    response ← fetch(url, {
        signal: signal,
        timeout: config.timeoutMs,
        headers: {
            "User-Agent": "PI-Agent/1.0 (Educational purposes)"
        }
    })
    
    IF response.status >= 400:
        THROW Error("HTTP {response.status}: {response.statusText}")
    
    html ← await response.text()
    RETURN html
END FUNCTION


FUNCTION extractTitle(html: string): STRING:
    // Extract <title> tag content
    match ← regexMatch(html, /<title[^>]*>(.*?)<\/title>/is)
    IF match IS NULL:
        RETURN "Untitled"
    
    title ← decodeHtmlEntities(match[1])
    RETURN sanitize(title).TRIM()
END FUNCTION


FUNCTION extractTextContent(html: string, maxLength: number): STRING:
    // Remove scripts and styles
    html ← removeTags(html, ["script", "style", "noscript"])
    
    // Remove navigation, footer, header
    html ← removeTags(html, ["nav", "footer", "header", "aside"])
    
    // Extract main content (heuristic: look for <main> or <article>)
    contentMatch ← regexMatch(html, /<main[^>]*>(.*?)<\/main>/is) 
    IF contentMatch IS NULL:
        contentMatch ← regexMatch(html, /<article[^>]*>(.*?)<\/article>/is)
    
    IF contentMatch IS NOT NULL:
        html ← contentMatch[1]
    
    // Replace block elements with newlines
    html ← replaceTagsWithNewline(html, ["div", "p", "li", "h1", "h2", "h3", "br"])
    
    // Extract text from remaining tags
    text ← stripTags(html)
    
    // Clean whitespace
    text ← normalizeWhitespace(text)
    
    // Truncate if needed
    IF text.length > maxLength:
        text ← text.substring(0, maxLength) + "..."
    
    RETURN text
END FUNCTION


FUNCTION extractLinks(html: string): Array<string>:
    links ← []
    matches ← regexMatches(html, /<a[^>]*href=["']([^"']+)["'][^>]*>/gi)
    
    FOR EACH match IN matches:
        url ← match[1]
        IF isAbsoluteUrl(url):
            links.ADD(url)
        ELSE:
            // Convert relative URL to absolute
            absoluteUrl ← resolveUrl(currentUrl, url)
            links.ADD(absoluteUrl)
    
    // Remove duplicates
    RETURN unique(links)
END FUNCTION


FUNCTION formatFetchResult(result: FetchResult): STRING:
    lines ← []
    lines.ADD("Title: {result.title}")
    lines.Add("")
    lines.Add("Content:")
    lines.Add(result.content)
    lines.Add("")
    lines.Add("Links found ({result.links.length}):")
    
    FOR EACH link IN result.links:
        lines.Add("  - {link}")
    
    lines.Add("")
    lines.Add("Word count: {formatNumber(result.wordCount)}")
    
    RETURN lines.JOIN("\n")
END FUNCTION
```

### 5.3 HTTP Client (`lib/http.ts`)

```
FUNCTION fetchWithRetry(url: string, options: RequestOptions): Promise<Response>
    maxRetries ← 3
    delayMs ← 1000
    
    FOR attempt FROM 1 TO maxRetries:
        TRY:
            response ← fetch(url, options)
            
            IF response.ok:
                RETURN response
            
            // Don't retry on client errors (4xx) except 429
            IF response.status < 500 AND response.status != 429:
                THROW Error("HTTP {response.status}")
            
            // Wait before retry (exponential backoff)
            IF attempt < maxRetries:
                WAIT delayMs
                delayMs ← delayMs * 2
        
        CATCH Error AS e:
            IF attempt == maxRetries:
                THROW Error("Request failed after {maxRetries} attempts: {e.message}")
            
            WAIT delayMs
            delayMs ← delayMs * 2
END FUNCTION
```

### 5.4 Configuration (`lib/config.ts`)

```
FUNCTION loadConfig(): ExtensionConfig
    config ← {
        searchProvider: ENV["SEARCH_PROVIDER"] OR "serpapi",
        apiKey: ENV["SERPAPI_KEY"] OR ENV["BRAVE_API_KEY"] OR "",
        maxResults: PARSE_INT(ENV["MAX_RESULTS"]) OR 5,
        maxContentLength: PARSE_INT(ENV["MAX_CONTENT_LENGTH"]) OR 10000,
        timeoutMs: PARSE_INT(ENV["FETCH_TIMEOUT"]) OR 10000
    }
    
    RETURN config
END FUNCTION


SEARCH_PROVIDERS ← {
    serpapi: {
        name: "SerpAPI",
        baseUrl: "https://serpapi.com/search",
        requiresKey: TRUE,
        keyEnv: "SERPAPI_KEY"
    },
    brave: {
        name: "Brave Search",
        baseUrl: "https://api.search.brave.com/res/v1/web/search",
        requiresKey: TRUE,
        keyEnv: "BRAVE_API_KEY"
    },
    duckduckgo: {
        name: "DuckDuckGo",
        baseUrl: "https://html.duckduckgo.com/html/",
        requiresKey: FALSE,
        keyEnv: NULL
    }
}
```

---

## 6. Error Handling Strategy

### 6.1 Error Categories

| Category | HTTP Status | Action |
|----------|-------------|--------|
| **Network Error** | N/A | Retry with backoff (3 attempts) |
| **Rate Limit** | 429 | Retry after delay, then fail |
| **Auth Error** | 401 | Fail immediately with clear message |
| **Not Found** | 404 | Fail with "Page not found" |
| **Forbidden** | 403 | Fail with "Access denied" |
| **Server Error** | 5xx | Retry with backoff |

### 6.2 User-Facing Error Messages

```
✅ "Search failed: No API key provided. Set SERPAPI_KEY or BRAVE_API_KEY"
✅ "Search failed: Rate limit exceeded. Try again in 60 seconds."
✅ "Fetch failed: Could not connect to example.com. Check if the site is reachable."
✅ "Fetch failed: Access denied (403). The site may block automated fetches."
✅ "Fetch failed: Unsupported file type. Only HTML pages are supported."
```

---

## 7. Configuration Reference

### 7.1 Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `SEARCH_PROVIDER` | `serpapi` | Default search provider |
| `SERPAPI_KEY` | — | SerpAPI API key |
| `BRAVE_API_KEY` | — | Brave Search API key |
| `MAX_RESULTS` | `5` | Default max search results |
| `MAX_CONTENT_LENGTH` | `10000` | Max content length for fetch (chars) |
| `FETCH_TIMEOUT` | `10000` | Fetch timeout in milliseconds |

### 7.2 Tool-Level Overrides

Users can override defaults per-tool call:
```typescript
// Use Brave with 10 results
web_search(query: "AI news", provider: "brave", max_results: 10)

// Fetch with custom length limit
web_fetch(url: "https://example.com", max_content_length: 5000)
```

---

## 8. Testing Plan

### 8.1 Unit Tests

| Test | Input | Expected Output |
|------|-------|-----------------|
| Empty query | `query: ""` | Error: "Query cannot be empty" |
| Invalid URL | `url: "not-a-url"` | Error: "Invalid URL format" |
| Unsupported file | `url: "https://example.com/file.pdf"` | Error: "Unsupported file type" |
| Max results cap | `max_results: 50` | Capped to 20 |
| Truncated snippet | Snippet > 200 chars | Truncated to 200 + "..." |

### 8.2 Integration Tests

| Scenario | Provider | Expected |
|----------|----------|----------|
| Successful search | SerpAPI | 5 results, formatted |
| Successful search | Brave | 5 results, formatted |
| Successful search | DuckDuckGo | 5 results, formatted |
| Network timeout | Any | Error after 10s |
| Rate limit | SerpAPI | 429 → retry → success or error |

### 8.3 Manual Testing Checklist

- [ ] Tool appears in Pi's tool list
- [ ] Search returns properly formatted results
- [ ] Fetch extracts readable text
- [ ] Links are extracted correctly
- [ ] Word count is accurate
- [ ] Error messages are clear and actionable
- [ ] Timeout works correctly
- [ ] Multiple providers switch properly

---

## 9. Future Enhancements

| Feature | Priority | Description |
|---------|----------|-------------|
| Caching | Medium | Cache search results for 5 minutes |
| JS Rendering | Low | Use headless browser for JS-heavy sites |
| PDF Support | Low | Extract text from PDF files |
| Image Search | Low | Add image search capability |
| Advanced Filters | Medium | Date range, site-specific search |
| Result Summarization | Medium | AI-powered result summarization |

---

## 10. Appendix

### 10.1 References

- [PI Agent Extension API](https://github.com/mariozechner/pi-coding-agent)
- [SerpAPI Documentation](https://serpapi.com/docs)
- [Brave Search API](https://brave.com/search/api/)
- [DuckDuckGo HTML Version](https://html.duckduckgo.com)

### 10.2 Changelog

| Version | Date | Changes |
|---------|------|---------|
| 1.0.0 | 2026-08-03 | Initial design document |

---

**End of Design Document**
