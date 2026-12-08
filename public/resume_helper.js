/**
 * Shared Resume Parsing, Quality Validation, Vision OCR Rescue & Quick-Fill Profile Helper
 * Used across live.html, recruiter.html, and index.html / app.js.
 */
(function (global) {
  'use strict';

  function getAuthHeaders(extra = {}) {
    const headers = Object.assign({ 'Accept': 'application/json' }, extra);
    try {
      const token = global.PlanckAuth && typeof global.PlanckAuth.getToken === 'function'
        ? global.PlanckAuth.getToken() : '';
      const refreshToken = global.PlanckAuth && typeof global.PlanckAuth.getRefreshToken === 'function'
        ? global.PlanckAuth.getRefreshToken() : '';
      if (token) headers['Authorization'] = `Bearer ${token}`;
      if (refreshToken) headers['x-refresh-token'] = refreshToken;
    } catch (e) {}
    return headers;
  }

  function compileQuickProfile(qp) {
    if (!qp || typeof qp !== 'object') return '';
    const name = typeof qp.name === 'string' ? qp.name.trim() : '';
    const targetRole = typeof qp.targetRole === 'string' ? qp.targetRole.trim() : '';
    const years = (typeof qp.yearsExperience === 'string' || typeof qp.yearsExperience === 'number')
      ? String(qp.yearsExperience).trim() : '';
    const techStack = typeof qp.techStack === 'string' ? qp.techStack.trim() : '';
    const highlights = typeof qp.highlights === 'string' ? qp.highlights.trim() : '';
    if (!targetRole || !techStack) return '';
    const lines = ['Candidate Profile (Quick Fill):'];
    if (name) lines.push(`- Name: ${name}`);
    lines.push(`- Role: ${targetRole}`);
    if (years) lines.push(`- Experience: ${years}`);
    lines.push(`- Core Tech Stack: ${techStack}`);
    if (highlights) lines.push(`- Key Projects & Highlights: ${highlights}`);
    return lines.join('\n');
  }

  function validateResumeQuality(rawText, quickProfile) {
    const compiledQuick = compileQuickProfile(quickProfile);
    if (compiledQuick) {
      const qWords = compiledQuick.split(/\s+/).filter(Boolean).length;
      if (qWords >= 10) {
        return { isValid: true, status: 'good', wordCount: qWords, warnings: [], isQuickProfile: true };
      }
    }

    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!text) {
      return {
        isValid: false,
        status: 'empty',
        wordCount: 0,
        warnings: ['No resume content found. Upload a file, paste key points, or switch to Quick Fill.'],
        isQuickProfile: false
      };
    }

    const words = text.split(/\s+/).filter(Boolean);
    const wordCount = words.length;
    const warnings = [];

    const isQuickText = text.startsWith('Candidate Profile (Quick Fill):') && /Role:/i.test(text) && /Core Tech Stack:/i.test(text);
    if (isQuickText && wordCount >= 12) {
      return { isValid: true, status: 'good', wordCount, warnings: [], isQuickProfile: true };
    }

    if (wordCount < 15) {
      return {
        isValid: false,
        status: 'empty',
        wordCount,
        warnings: ['Almost no text was extracted (<15 words). If this PDF is scanned, click "Auto-Fix with Vision OCR" or use Quick Fill.'],
        isQuickProfile: false
      };
    }

    const garbledMatches = text.match(/[\uFFFD\x00-\x08\x0B\x0C\x0E-\x1F]|[^\x20-\x7E\r\n\t\u00A0-\u024F\u2010-\u2027\u2030-\u205E\u20AC\u2122\u25AA-\u25CF\u2713-\u2717]/g) || [];
    const garbledRatio = garbledMatches.length / Math.max(1, text.length);
    const replacementCharCount = (text.match(/\uFFFD/g) || []).length;
    if (garbledRatio > 0.05 || replacementCharCount >= 5 || text.startsWith('PK\x03\x04')) {
      return {
        isValid: false,
        status: 'unreadable',
        wordCount,
        warnings: ['Garbled font encoding detected. Click "Auto-Fix with Vision OCR" or use Quick Fill / paste key points.'],
        isQuickProfile: false
      };
    }

    if (wordCount < 30) {
      return {
        isValid: false,
        status: 'unreadable',
        wordCount,
        warnings: [`Only ${wordCount} words extracted (minimum 30 needed). Try "Auto-Fix with Vision OCR" or fill the Quick Profile blocks.`],
        isQuickProfile: false
      };
    }

    const singleCharWords = words.filter(w => /^[A-Za-z]$/.test(w)).length;
    const avgWordLen = words.reduce((acc, w) => acc + w.length, 0) / Math.max(1, wordCount);
    if ((singleCharWords / Math.max(1, wordCount)) > 0.30) {
      warnings.push('Text has spaced-out letters. Check the preview below or click "Auto-Fix with Vision OCR".');
    }
    if (avgWordLen > 14) {
      warnings.push('Words appear glued together without spaces. Review below or click "Auto-Fix with Vision OCR".');
    }

    const signalPatterns = [
      /\b(experience|work history|employment|skills|technologies|education|projects|summary|profile)\b/i,
      /\b(engineer|developer|architect|manager|analyst|designer|scientist|lead|senior|staff|fullstack|backend|frontend|devops|qa|consultant)\b/i,
      /\b(20\d{2}|19\d{2}|present|years?)\b/i,
      /\b(java|python|javascript|typescript|react|node|spring|aws|azure|gcp|sql|postgres|kafka|redis|docker|kubernetes|c\+\+|go|golang|rust|angular|vue|\.net|swift|kotlin|terraform|spark)\b/i
    ];
    if (signalPatterns.filter(re => re.test(text)).length < 2) {
      warnings.push('Text has few resume signals (role, skills, dates). Verify your actual work history is shown.');
    }

    return {
      isValid: true,
      status: warnings.length > 0 ? 'warning' : 'good',
      wordCount,
      warnings,
      isQuickProfile: false
    };
  }

  /**
   * Coordinate-aware PDF text extraction preserving line breaks and word spacing cleanly.
   */
  async function extractPdfTextLayoutAware(arrayBuffer) {
    if (!global.pdfjsLib) {
      throw new Error('PDF parser is still loading. Please retry in a second or use Quick Fill.');
    }
    const copy = arrayBuffer.slice(0);
    const pdf = await global.pdfjsLib.getDocument({ data: copy }).promise;
    const pageTexts = [];
    const maxPages = Math.min(pdf.numPages, 6);

    for (let i = 1; i <= maxPages; i++) {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      const items = (textContent.items || [])
        .filter(it => it && typeof it.str === 'string' && it.str.length > 0)
        .map(it => ({
          str: it.str,
          x: (it.transform && it.transform[4]) || 0,
          y: (it.transform && it.transform[5]) || 0,
          w: it.width || 0
        }));

      // Group into horizontal lines by Y-coordinate tolerance (4pt)
      const lines = [];
      for (const item of items) {
        let line = lines.find(l => Math.abs(l.y - item.y) <= 4);
        if (!line) {
          line = { y: item.y, items: [] };
          lines.push(line);
        }
        line.items.push(item);
      }

      // Sort lines top-to-bottom (higher Y first in PDF coordinates), items left-to-right
      lines.sort((a, b) => b.y - a.y);
      const formattedLines = lines.map(line => {
        line.items.sort((a, b) => a.x - b.x);
        let out = '';
        let prevEnd = null;
        for (const it of line.items) {
          const piece = it.str;
          if (prevEnd !== null) {
            const gap = it.x - prevEnd;
            if (gap > 2 && !out.endsWith(' ') && !piece.startsWith(' ')) {
              out += (gap > 24 ? '  ' : ' ');
            }
          }
          out += piece;
          prevEnd = it.x + (it.w || piece.length * 4);
        }
        return out.replace(/[ \t]{3,}/g, '  ').trim();
      }).filter(Boolean);

      pageTexts.push(formattedLines.join('\n'));
    }

    return pageTexts.join('\n\n').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  async function renderPdfPagesToImages(arrayBuffer, maxPages = 3) {
    if (!global.pdfjsLib) {
      throw new Error('PDF renderer is still loading.');
    }
    const copy = arrayBuffer.slice(0);
    const pdf = await global.pdfjsLib.getDocument({ data: copy }).promise;
    const count = Math.min(pdf.numPages, maxPages);
    const images = [];
    for (let i = 1; i <= count; i++) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1.5 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.min(viewport.width, 1800);
      canvas.height = Math.min(viewport.height, 2400);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      images.push(canvas.toDataURL('image/jpeg', 0.82));
    }
    return images;
  }

  function readImageFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Could not read image file.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Invalid image file.'));
        img.onload = () => {
          const maxDim = 1600;
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            const ratio = Math.min(maxDim / w, maxDim / h);
            w = Math.round(w * ratio);
            h = Math.round(h * ratio);
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.84));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function parseResumeFile(file) {
    if (!file) throw new Error('No file selected.');
    const fileName = file.name || 'resume';
    const lower = fileName.toLowerCase();
    const isPdf = lower.endsWith('.pdf') || file.type === 'application/pdf';
    const isDocx = lower.endsWith('.docx') || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const isDoc = lower.endsWith('.doc') || file.type === 'application/msword';
    const isImage = /\.(png|jpe?g|webp)$/i.test(lower) || (file.type && file.type.startsWith('image/'));

    if (isDoc) {
      return {
        text: '',
        fileName,
        isPdf: false,
        isImage: false,
        needsOcr: false,
        arrayBuffer: null,
        quality: {
          isValid: false,
          status: 'unreadable',
          wordCount: 0,
          warnings: ['Legacy .doc format is not supported directly. Export as .docx/.pdf, paste your resume text, or use Quick Fill below.']
        }
      };
    }

    if (isImage) {
      return {
        text: '',
        fileName,
        isPdf: false,
        isImage: true,
        needsOcr: true,
        arrayBuffer: null,
        quality: {
          isValid: false,
          status: 'empty',
          wordCount: 0,
          warnings: ['Resume image detected — running Vision OCR...']
        }
      };
    }

    let extractedText = '';
    let arrayBuffer = null;

    if (isPdf) {
      arrayBuffer = await file.arrayBuffer();
      extractedText = await extractPdfTextLayoutAware(arrayBuffer);
    } else if (isDocx) {
      if (!global.mammoth) {
        throw new Error('DOCX parser is still loading. Please retry in a second or use Quick Fill.');
      }
      arrayBuffer = await file.arrayBuffer();
      const result = await global.mammoth.extractRawText({ arrayBuffer });
      extractedText = (result.value || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    } else {
      extractedText = (await file.text()).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    const quality = validateResumeQuality(extractedText);
    const needsOcr = isPdf && (!quality.isValid || quality.status === 'warning');
    return { text: extractedText, fileName, isPdf, isImage: false, needsOcr, arrayBuffer, quality };
  }

  async function runVisionOcrForFile(file, existingArrayBuffer) {
    const lower = (file && file.name ? file.name : '').toLowerCase();
    const isPdf = lower.endsWith('.pdf') || (file && file.type === 'application/pdf');
    let images = [];
    if (isPdf) {
      const buf = existingArrayBuffer || await file.arrayBuffer();
      images = await renderPdfPagesToImages(buf, 3);
    } else {
      images = [await readImageFileAsDataUrl(file)];
    }

    const res = await fetch('/api/resume/ocr', {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'same-origin',
      body: JSON.stringify({ images, fileName: file ? file.name : 'resume' })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Vision OCR could not read this file. Please switch to Quick Fill or paste your key points.');
    }
    return data;
  }

  async function fetchAccountContext(roomId, opts = {}) {
    const params = new URLSearchParams();
    if (roomId) params.set('roomId', roomId);
    if (opts && opts.summary) params.set('summary', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await fetch(`/api/context${qs}`, {
      headers: getAuthHeaders(),
      credentials: 'same-origin'
    });
    const data = await res.json().catch(() => ({}));
    if (data && data.hasValidResume) {
      try {
        if (data.context) localStorage.setItem('planck_candidate_context', data.context);
        if (data.targetRole !== undefined) localStorage.setItem('planck_target_role', data.targetRole || '');
        if (data.jobDescription !== undefined) localStorage.setItem('planck_job_description', data.jobDescription || '');
        if (data.quickProfile) localStorage.setItem('planck_quick_profile', JSON.stringify(data.quickProfile));
        localStorage.setItem('planck_has_valid_resume', 'true');
      } catch (e) {}
    }
    return data;
  }

  async function saveAccountContext(payload) {
    const res = await fetch('/api/context', {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      credentials: 'same-origin',
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      try {
        if (data.context) localStorage.setItem('planck_candidate_context', data.context);
        localStorage.setItem('planck_target_role', data.targetRole || '');
        localStorage.setItem('planck_job_description', data.jobDescription || '');
        if (data.quickProfile) {
          localStorage.setItem('planck_quick_profile', JSON.stringify(data.quickProfile));
        }
        localStorage.setItem('planck_has_valid_resume', 'true');
      } catch (e) {}
    }
    return { ok: res.ok && !!data.ok, status: res.status, data };
  }

  global.PlanckResumeHelper = {
    getAuthHeaders,
    compileQuickProfile,
    validateResumeQuality,
    extractPdfTextLayoutAware,
    renderPdfPagesToImages,
    readImageFileAsDataUrl,
    parseResumeFile,
    runVisionOcrForFile,
    fetchAccountContext,
    saveAccountContext
  };
})(window);
