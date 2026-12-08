/**
 * Centralized semantic selectors for https://gemini.google.com.
 *
 * Avoids obfuscated/hashed CSS class names so UI changes from Google can be
 * fixed in one place. Selectors are evaluated in priority order.
 */
export const SELECTORS = {
  /** Prompt input box (rich contenteditable or semantic textbox). */
  input: [
    'div[contenteditable="true"][role="textbox"]',
    'rich-textarea div[contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
    'div[contenteditable="true"][aria-label*="prompt" i]',
    'div[contenteditable="true"][aria-label*="Gemini" i]',
    'div[contenteditable="true"][aria-label*="Ask" i]',
    'textarea[aria-label*="prompt" i]',
  ],

  /** Send / submit button once text is entered. */
  sendButton: [
    'button[aria-label*="Send message" i]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="Submit" i]',
    'button[aria-label*="إرسال" i]',
    'button[mattooltip*="Send" i]',
    'button[data-test-id*="send" i]',
  ],

  /** Containers for the prompt composer (used to scope Stop/Idle checks away from sidebars). */
  composerContainers: [
    "input-area-v2",
    "input-container",
    ".input-area-container",
    ".input-area",
    "chat-window-content",
  ],

  /**
   * Stop generating button shown ONLY while Gemini is streaming a response.
   * Deliberately avoids broad `[aria-label*="Stop" i]` so sidebar chat titles like
   * "Claude Desktop" ("De[stop]") never trigger a permanent false-positive.
   */
  stopButton: [
    'button[aria-label="Stop response" i]',
    'button[aria-label="Stop generating" i]',
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label="Stop" i]',
    'button[aria-label*="إيقاف الرد" i]',
    'button[aria-label*="إيقاف الاستجابة" i]',
    'button[aria-label*="إيقاف الإنشاء" i]',
    'button[aria-label="إيقاف" i]',
    'button[mattooltip*="Stop response" i]',
    'button[mattooltip*="Stop generating" i]',
    'button[mattooltip*="إيقاف" i]',
    'button[data-test-id="stop-button"]',
    "button.send-button.stop",
  ],

  /** Microphone / dictate / voice / send button that reappears in idle state after Stop disappears. */
  idleActionButton: [
    'button[aria-label*="Dictate" i]',
    'button[aria-label*="Microphone" i]',
    'button[aria-label*="Use microphone" i]',
    'button[aria-label*="Voice" i]',
    'button[aria-label*="الميكروفون" i]',
    'button[aria-label*="Send message" i]',
    'button[aria-label*="إرسال" i]',
  ],

  /** Loading / thinking indicators shown while a model (e.g., Neon / Thinking) is generating. */
  generatingIndicators: [
    "thinking-overlay",
    "chat-loading-animation",
    "model-response mat-progress-spinner",
    "response-container mat-progress-spinner",
    'model-response [role="progressbar"]',
  ],

  /**
   * Action buttons rendered inside a model response turn's footer once generation completes
   * (Copy response, Redo, Good/Bad response, Share, etc.).
   * Evaluated ONLY outside `<code-block>` / `<message-content>` so per-code-block Copy
   * buttons never trigger a premature mid-stream completion.
   */
  turnCompleteIndicators: [
    "message-actions button",
    "thumb-up-button button",
    "thumb-down-button button",
    "regenerate-button button",
    'message-actions copy-button button',
    'button[aria-label*="Copy response" i]',
    'button[aria-label="Redo" i]',
    'button[aria-label*="Good response" i]',
    'button[aria-label*="Bad response" i]',
    'button[aria-label*="Share & export" i]',
    'button[aria-label*="نسخ الرد" i]',
    'button[aria-label*="إعادة" i]',
    'button[aria-label*="رد جيد" i]',
  ],

  /**
   * New chat trigger in the sidebar / header.
   * Deliberately prefers `a[href="/app"]` / exact `aria-label="New chat"` over the top-left
   * logo (`a[href="/"][aria-label="Gemini - new chat"]`), which causes a full page reload.
   */
  newChatButton: [
    'a[href="/app"][aria-label="New chat" i]',
    'a[href="/app"]',
    '[data-test-id="new-chat-button"] a',
    'button[aria-label="New chat" i]',
    'a[aria-label="New chat" i]',
    'a[aria-label*="محادثة جديدة" i]',
    'button[aria-label*="محادثة جديدة" i]',
    '[data-test-id="new-chat-button"]',
  ],

  /** Scrollable main conversation container observed for DOM mutations. */
  chatContainer: [
    "chat-window",
    "main",
    '[role="main"]',
    "infinite-scroller",
  ],

  /**
   * Individual model response turn elements (ordered from most specific to fallback).
   * The scraper selects the first selector that matches at least one node.
   */
  responseTurns: [
    "model-response",
    '[data-message-author-role="model"]',
    "response-container",
  ],

  /**
   * Inner content container inside a single response turn.
   * Evaluated relative to the matched response turn node.
   */
  responseContent: [
    "message-content .markdown",
    "message-content",
    ".model-response-text .markdown",
    ".markdown",
  ],

  /** Elements indicating the user is signed out. */
  signedOutIndicators: [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com/v3/signin"]',
    'a[href*="gemini.google.com/signin"]',
    'a[aria-label*="Sign in" i]',
    'button[aria-label*="Sign in" i]',
    'a[aria-label*="تسجيل الدخول" i]',
    'button[aria-label*="تسجيل الدخول" i]',
  ],

  /** Elements indicating a signed-in Google account session on Gemini Web. */
  signedInIndicators: [
    'a[aria-label*="Google Account" i]',
    'button[aria-label*="Google Account" i]',
    'a[href*="SignOutOptions"]',
    'a[aria-label*="حساب Google" i]',
    'button[aria-label*="حساب Google" i]',
  ],

  /** Button that opens the upload & tools menu next to the prompt box. */
  uploadMenuButton: [
    'button[aria-label="Upload & tools"]',
    'button[aria-label*="Upload & tools" i]',
    'button[aria-label*="Upload" i]',
    'button[aria-label*="Add file" i]',
    'button[aria-label*="Open upload" i]',
    'button[aria-label*="تحميل" i]',
    'button[aria-label*="إضافة ملف" i]',
    "uploader button",
  ],

  /** Menu item inside the upload overlay that triggers local file selection. */
  uploadFilesMenuItem: [
    '[data-test-id="local-images-files-uploader-button"]',
    '[role="menuitem"][aria-label*="Upload files" i]',
    '[role="menuitem"][aria-label*="Upload" i]',
    '[role="menuitem"][aria-label*="تحميل ملف" i]',
    '[data-test-id="hidden-local-file-upload-button"]',
  ],

  /** Preview chips / cards shown when files are attached to the draft prompt. */
  attachmentPreview: [
    "uploader-file-preview",
    '[data-test-id*="file-preview" i]',
    '[data-test-id*="image-preview" i]',
    'button[aria-label*="Remove file" i]',
    'button[aria-label*="Remove image" i]',
    'button[aria-label*="Remove attachment" i]',
    'button[aria-label*="Remove" i][class*="cancel" i]',
    'button[aria-label*="إزالة" i]',
  ],

  /** Progress indicators shown while attached files are still uploading. */
  uploadProgress: [
    'uploader-file-preview [role="progressbar"]',
    "uploader-file-preview mat-progress-spinner",
    "uploader-file-preview mat-progress-bar",
    'input-area-v2 [role="progressbar"]',
    "input-area-v2 mat-progress-spinner",
    "input-area-v2 mat-progress-bar",
  ],
} as const;

export const GEMINI_APP_URL = "https://gemini.google.com/app";
export const GEMINI_SIGNIN_URL =
  "https://accounts.google.com/AccountChooser?continue=https%3A%2F%2Fgemini.google.com%2Fsignin%3Fcontinue%3Dhttps%3A%2F%2Fgemini.google.com%2F&followup=https%3A%2F%2Fgemini.google.com%2Fsignin%3Fcontinue%3Dhttps%3A%2F%2Fgemini.google.com%2F&osid=1&passive=1209600&flowName=GlifWebSignIn&flowEntry=AccountChooser";
export const STABILITY_DEBOUNCE_MS = 850;
