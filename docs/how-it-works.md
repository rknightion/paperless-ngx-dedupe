---
title: How It Works
description: The MinHash/LSH deduplication pipeline — shingling, signatures, candidate detection, scoring, and clustering
kind: explanation
reader: user
---

# How It Works

Paperless NGX Dedupe uses a multi-stage pipeline to identify duplicate documents efficiently. This page explains each stage in plain terms.

## Overview

The pipeline works in three broad phases:

1. **Sync** documents from Paperless-NGX and prepare their text
2. **Index** documents using probabilistic data structures (MinHash + LSH) to find candidate pairs without comparing every document to every other
3. **Score and group** candidates using Jaccard similarity, fuzzy text matching, and a discriminative penalty, then cluster them for review

Short documents follow the exact-match path described below instead of MinHash and LSH.

```mermaid
flowchart LR
    A[Sync] --> B[Shingle]
    A --> G[Exact short-text match]
    B --> C[MinHash]
    C --> D[LSH]
    D --> E[Score]
    E --> F[Cluster]
    G --> F
    style A fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style B fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style C fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style D fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style E fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style F fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style G fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
```

## Step 1: Document Sync

When you trigger a sync, Paperless NGX Dedupe fetches documents from your Paperless-NGX instance via its REST API.

For each document, the sync process:

- Stores metadata (title, correspondent, document type, tags, dates)
- Extracts the full OCR text content
- Normalizes the text: applies NFKC Unicode normalization, rejoins alphabetic line-wrap hyphens, lowercases, collapses whitespace and trims
- Computes a fingerprint (a change-detection hash of content and metadata) so future syncs can skip unchanged documents

After the first full sync, incremental syncs only fetch documents that have changed.

## Step 2: Shingling

Before comparing documents, punctuation, symbols and compatibility ligatures are normalised into spaces for shingling without altering the stored exact content hash. The text is then split into overlapping word groups called **shingles** (also known as n-grams).

With the default `ngramSize` of 3, the sentence "the quick brown fox jumps" produces these shingles:

- "the quick brown"
- "quick brown fox"
- "brown fox jumps"

Each document becomes a **set of shingles**. Two documents that share many shingles have similar content, measured by the Jaccard similarity:

\[
J(A, B) = \frac{|A \cap B|}{|A \cup B|}
\]

Documents with fewer words than `minWords` skip shingling and MinHash. Short documents that contain
words can still be grouped when the stored hashes of their normalised text match. Near matches and
blank scans do not qualify. Exact matches receive a similarity score of 1 for each dimension.
Tag exclusions and remembered pair decisions also apply to these exact matches.

## Step 3: MinHash Signatures

Comparing shingle sets directly is expensive -- each set can contain thousands of entries, and comparing every pair of documents would be O(n^2).

MinHash compresses each shingle set into a compact fixed-size **signature** (a list of 256 numbers by default, controlled by `numPermutations`). The key property is:

> The probability that two MinHash signatures agree at any position equals the Jaccard similarity of the original shingle sets.

This means we can estimate how similar two documents are by comparing their short signatures instead of their full shingle sets. The more permutations, the more accurate the estimate, but at the cost of more memory and CPU.

## Step 4: Locality-Sensitive Hashing (LSH)

Even with compact signatures, comparing every pair of documents is still O(n^2). LSH solves this by only comparing documents that are **likely** to be similar.

The technique works by dividing each signature into **bands** (default: 42). Each band is a short segment of the signature. Documents are placed into hash buckets based on each band. Two documents that land in the same bucket for _any_ band become a **candidate pair**.

The band/row structure creates an S-curve probability threshold:

- Document pairs with high similarity are almost certain to be candidates
- Pairs with low similarity are almost certain to be filtered out
- The transition region depends on the number of bands and rows per band

With 256 permutations and 42 bands (6 rows per band across 252 signature positions), the candidate funnel captures OCR-noise near-copies down to the pre-filter range while keeping false candidates and index memory bounded before the final `similarityThreshold` filter (default: 0.75) removes weaker matches.

## Step 5: Similarity Scoring

Each candidate pair from LSH is scored using a **2-weight base score** with a **discriminative penalty**:

### Base score (weighted average)

1. **Jaccard Similarity** (default weight: 60) -- Set overlap of shingle sets, estimated from MinHash signatures. Measures how much text content the two documents share.

2. **Fuzzy Text Similarity** (default weight: 40) - An edit-distance ratio on sorted words from a character sample of the normalised text (controlled by `fuzzySampleSize`). Punctuation and symbols are treated as word separators, so differences that leave the sampled words unchanged do not reduce the fuzzy score.

The two weights are normalized (they must sum to 100) to produce a base score:

```text
base = (jaccard × J_weight + fuzzy × F_weight) / (J_weight + F_weight)
```

### Discriminative penalty

3. **Discriminative Score** -- Extracts structured data from both documents and compares the token sets using conflict-sensitive weighted aggregation. This targets template-based documents and deliberate document revisions that share most of their text but differ in key details. The classifier detects:

      - **Revisions and status markers** (`draft`, `final`, `amended`, `version 1.0`, `v2.1`, `rev 3`)
      - **Reporting periods** (`Q1 2025`, `H2 2024`, `FY 2025`, `Tax Year 2024`)
      - **Dates and times** (all common date formats including DD-Mon-YYYY, ISO, month names, plus 12h/24h/military times)
      - **Summary totals** (amounts tied to total keywords such as `total`, `grand total`, `amount due`, and `closing balance`)
      - **Monetary amounts** (with currency symbols, codes, or near financial keywords)
      - **Rates and percentages** (`4.2%`, `22%`, `150 bps`)
      - **Contract quantities and terms** (`5 seats`, `30 days`, `12 months`, `24 months`)
      - **Identifiers** (invoice/order/ticket/tracking numbers, booking refs, account IDs)
      - **Reference numbers** (6+ digit sequences, dash-separated digit groups)
      - **Routes** (directional travel codes like `Out: BSK - LON` vs `Ret: LON - BSK`)

      When high-signal categories (revisions, periods, totals, rates, quantities, dates, or identifiers) conflict strongly, conflict-sensitive aggregation prevents shared header metadata or matching line items from diluting the penalty. This separates monthly invoices, bank statements, revised policies, quarterly reports, tax notices, amended contracts, and train/flight tickets.

The matcher recognises month names and common revision, invoice, order and total labels in English, German, French and Spanish. It uses fixed word lists, not translation. Other wording may go unrecognised, so check the highlighted differences before removing a copy.

The group detail's **Why these matched** and **Key differences** sections extract structured
details from the first 50000 characters of each document's normalised text, or the current
`fuzzySampleSize` if it is larger. This is the same scan bound used for discriminative scoring.
Details beyond that bound are not shown, so review the documents before deciding.

Signed amounts and accounting parentheses distinguish credits from positive amounts. A value
without a currency can match the same value with a currency when there is no conflicting currency;
different currency codes remain distinct. A revision marker present in only one document also
reduces the discriminative score. Letter-only identifiers require an explicit number, ID or travel
code label so ordinary field names are not treated as identifiers.

The discriminative score acts as a **multiplicative penalty** on the base score:

```text
final = base × (1 - penalty_strength/100 × (1 - discriminative_score))
```

When `discriminativePenaltyStrength` is 0, the penalty is disabled and the final score equals the base. At the default strength of 70, a pair with a low discriminative score (e.g., 0.2) would have its base score reduced by 56%. This helps filter out false positives where documents share common templates but have different substantive content.

!!! tip "Train and flight tickets"
    Outbound and return tickets from the same journey often share 95%+ of their text, differing only in route direction. The discriminative classifier detects reversed route codes (e.g., `BSK - LON` vs `LON - BSK`) and penalizes these pairs. If your library contains many travel documents, consider increasing the penalty strength to 80-90%.

Pairs scoring below `similarityThreshold` (default: 0.75) are discarded.

## Step 6: Clustering

Scored pairs are grouped into clusters using a **union-find** (disjoint-set) data structure. If document A is similar to B, and B is similar to C, all three end up in the same group -- even if A and C were not directly compared.

Each cluster becomes a **duplicate group** in the database with:

- A confidence score (averaged across all scored pairs in the group)
- Individual similarity dimension scores (Jaccard, fuzzy, discriminative)
- Member documents with a designated primary (the document with the lowest Paperless-NGX ID)

Groups are presented in the web UI for review, sorted by confidence.

## File facts and storage estimates

After an analysis, the worker refreshes file sizes for documents in pending duplicate groups.
Each distinct member costs one metadata request, made sequentially with the Paperless client's
normal retry and back-off. It does not download files or scan the rest of the library.

The dashboard's reclaimable storage estimate sums original and archive bytes for distinct
non-primary documents in pending groups. A document without an archive contributes zero archive
bytes. If any required size is unavailable, the total is shown as Unknown rather than understating
storage. Failed metadata reads leave those sizes unknown and do not discard the analysis results.
Run analysis again to refresh the cached estimate after upstream file changes.

The estimate is not a promise of immediate free disk space: deleted documents remain in Paperless's
recycle bin until purged. File sizes and matching checksums are review information and never trigger
automatic deletion. The duplicate detail page reads live per-member facts independently of this
cached dashboard estimate.

## Tuning Guide

### Too many false positives (unrelated documents grouped together)

- **Raise `similarityThreshold`** (e.g., 0.85 or 0.90) to require stronger matches
- **Increase `discriminativePenaltyStrength`** (e.g., 80-100) to penalize pairs that share boilerplate but differ in dates, amounts, or references. Especially useful for monthly invoices and train/flight tickets
- **Adjust confidence weights** to shift emphasis between Jaccard and fuzzy text matching
- **Reduce `numBands`** to narrow the LSH candidate funnel

### Missing obvious duplicates

- **Lower `similarityThreshold`** (e.g., 0.60) to allow weaker matches through
- **Reduce `discriminativePenaltyStrength`** (e.g., 0-30) if the penalty is filtering out legitimate duplicates that happen to have minor OCR differences in dates or amounts
- **Increase `numBands`** to widen the candidate funnel
- **Lower `minWords`** to allow near matches between shorter documents
- **Check `ngramSize`** -- a smaller value (2) is more sensitive to small differences

### Slow analysis on large libraries

- **Reduce `numPermutations`** (e.g., 128) for faster signature generation at the cost of some accuracy
- **Reduce `fuzzySampleSize`** (e.g., 2000) to speed up fuzzy text comparison
- **Increase `similarityThreshold`** to reduce the number of pairs that need scoring

### Understanding the relationship between bands and permutations

`numBands` must not exceed `numPermutations`. An even division uses every signature position; uneven division is also allowed. The number of rows per band is `floor(numPermutations / numBands)`. More rows per band means a higher effective LSH threshold (fewer candidates, higher precision). More bands means a lower effective threshold (more candidates, higher recall).

| Permutations | Bands | Rows/Band | Effect |
| ------------ | ----- | --------- | ------ |
| 256          | 42    | 6         | Default balance of near-copy recall, candidate volume, and index memory |
| 256          | 32    | 8         | Fewer candidates and lower memory, higher precision |
| 256          | 16    | 16        | Narrowest candidate pool, highest precision |
| 128          | 16    | 8         | Faster, with less stable estimates |
| 512          | 32    | 16        | More stable estimates, higher CPU |

## See Also

- [Architecture](architecture.md) -- monorepo structure, data flow diagrams, and database schema
- [Configuration](configuration.md) -- all algorithm parameters with ranges and defaults
