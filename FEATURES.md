# Wintether feature inventory

Generated from `capabilities.json`. The browser inventory maps 66 capability registrations. `implemented` describes available code. Verification is tracked separately.

## Browser operations

| Capability | Wintether equivalent | Managed | Personal |
| --- | --- | --- | --- |
| `list_tabs` | find tabs | verified | verified |
| `open_tab` | browser_new_tab | verified | verified |
| `close_tab` | browser_close_tab | verified | verified |
| `navigate` | act navigate with history | verified | verified |
| `snapshot` | observe | verified | verified |
| `read_text` | browser_text with page or element excerpts | verified | verified |
| `click` | act click and managed double_click | verified | verified |
| `hover` | act hover or browser_pointer | verified | verified |
| `type` | act type | verified | verified |
| `fill_form` | run form actions | verified | verified |
| `select_option` | act select | verified | verified |
| `press_key` | act key or browser_pointer | verified | verified |
| `scroll` | act scroll or browser_pointer | verified | verified |
| `wait_for` | wait visible text | verified | verified |
| `screenshot` | capture | verified | verified |
| `click_at` | act pointer | verified | verified |
| `run_js` | browser_evaluate | verified | verified |
| `upload_file` | act upload and file_picker | verified | verified |
| `drag` | act drag or browser_pointer | verified | verified |
| `extract_table` | browser_tables and structured export | verified | verified |
| `emulate` | browser_emulate | verified | verified |
| `answer_dialog` | act dialog | verified | verified |
| `save_watcher` | browser_watch_save | verified | verified |
| `list_watchers` | browser_watches | verified | verified |
| `run_watcher` | browser_watch_run and Library Check now | verified | verified |
| `delete_watcher` | browser_watch_remove | verified | verified |
| `list_media` | browser_media | verified | verified |
| `save_media` | browser_save_media | verified | verified |
| `save_pdf` | browser_pdf | verified | verified |
| `video_frame` | browser_video_frame | verified | verified |
| `wait_for_download` | browser_wait_download | verified | verified |
| `download_file` | act download | verified | verified |
| `list_downloads` | browser_downloads | verified | verified |
| `wait_for_user` | browser_handoff and tray Resume | verified | verified |
| `start_session` | browser_session | verified | verified |
| `end_session` | end_session | verified | verified |
| `request_bypass` | Request access to additional exact origins | replaced | verified |
| `network_requests` | browser_network | verified | verified |
| `network_request` | browser_response | verified | verified |
| `console_messages` | browser_console | verified | verified |
| `cookies` | browser_cookies | verified | verified |
| `storage` | browser_storage | verified | verified |
| `list_scripts` | browser_scripts | verified | verified |
| `save_script` | browser_script_save | verified | verified |
| `get_script` | browser_script_get and Library script preview | verified | verified |
| `run_script` | browser_script_run | verified | verified |
| `install_userscript` | Library import and activation | verified | verified |
| `get_requests` | Change requests inbox with optional reference images | verified | verified |
| `resolve_request` | Change requests reply and resolve | verified | verified |
| `apply_css` | browser_style | verified | verified |
| `clear_preview` | browser_style_clear | verified | verified |
| `save_style` | browser_script_save with CSS | verified | verified |
| `list_styles` | browser_scripts with CSS | verified | verified |
| `get_style` | browser_script_get for CSS and Library style preview | verified | verified |
| `delete_style` | browser_script_remove with CSS | verified | verified |
| `site_list` | browser_sites | verified | verified |
| `site_map` | browser_site_map from session history | verified | verified |
| `site_sessions` | browser_site_sessions | verified | verified |
| `site_notes` | browser_site_notes | verified | verified |
| `delete_script` | browser_script_remove | verified | verified |
| `save_flow` | save_flow and recording conversion | verified | verified |
| `run_flow` | run_flow | verified | verified |
| `list_flows` | list_flows | verified | verified |
| `delete_flow` | delete_flow | verified | verified |
| `load_tools` | tools discovery | replaced | replaced |
| `call_tool` | call dispatch | replaced | replaced |

## Release requirements

| Requirement | Coverage | Status |
| --- | --- | --- |
| `desktop.accessibility` | Desktop accessibility observations and identity recovery | verified |
| `desktop.background` | Background input, coordinate mapping and mixed DPI | verified |
| `desktop.clipboard` | Clipboard and shared input arbitration | verified |
| `desktop.recording` | Semantic desktop recording and replay | verified |
| `desktop.permissions` | Per-application permissions and revocation | verified |
| `desktop.workflows` | Cross-application workflows | verified |
| `browser.personal_chrome` | Live Chrome connection, consent and protected download | verified |
| `browser.personal_opera` | Live Opera connection, consent and protected download | verified |
| `browser.personal_recording` | Personal tab recording with masking and named inputs | verified |
| `browser.native_scope` | Engine-enforced scope for every personal operation | verified |
| `browser.gallery` | Gallery preview, import and activation | verified |
| `settings.control_center` | Popup, settings and accessible UI | verified |
| `settings.sound` | Sound library and per-event settings | verified |
| `settings.external` | Opt-in external integrations | verified |
| `runtime.performance` | Representative token and latency benchmarks | verified |
| `runtime.recovery` | Cancellation, crash recovery and cache invalidation | verified |
| `distribution.install` | Transactional install, rollback and uninstall | verified |
| `distribution.branding` | Source and distribution branding audit | verified |
