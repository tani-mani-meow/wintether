// A Windows window station has its own clipboard. Keep the verification
// process and its children in a disposable station for the entire test.
#include <windows.h>

#pragma comment(lib, "advapi32.lib")

#include <iostream>
#include <filesystem>
#include <string>

static int fail(const char* operation) {
    const DWORD code = GetLastError();
    std::cerr << operation << " failed (" << code << ").\n";
    return 2;
}

static std::wstring child_command(int argc, wchar_t** argv) {
    std::wstring command;
    for (int index = 1; index < argc; ++index) {
        const std::wstring argument = std::filesystem::absolute(argv[index]).make_preferred().wstring();
        if (argument.empty() || argument.back() == L'\\' || argument.find(L'"') != std::wstring::npos) return {};
        if (!command.empty()) command += L" ";
        command += L"\"" + argument + L"\"";
    }
    return command;
}

static int wait_for_child(PROCESS_INFORMATION process, DWORD timeout) {
    CloseHandle(process.hThread);
    if (WaitForSingleObject(process.hProcess, timeout) != WAIT_OBJECT_0) {
        TerminateProcess(process.hProcess, 2);
        CloseHandle(process.hProcess);
        std::cerr << "The private clipboard test timed out.\n";
        return 2;
    }
    DWORD result = 2;
    GetExitCodeProcess(process.hProcess, &result);
    CloseHandle(process.hProcess);
    return static_cast<int>(result);
}

int wmain(int argc, wchar_t** argv) {
    const bool freshLogon = argc == 5 && std::wstring(argv[4]) == L"--fresh-logon";
    if (argc != 4 && !freshLogon) {
        std::cerr << "Usage: run-private-clipboard-test.exe <node.exe> <test.mjs> <bundle directory> [--fresh-logon]\n";
        return 2;
    }
    std::wstring command = child_command(4, argv);
    if (command.empty()) return 2;

    if (freshLogon) {
        const std::wstring launcher = std::filesystem::absolute(argv[0]).wstring();
        command = L"\"" + launcher + L"\" " + command;
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        PROCESS_INFORMATION process{};
        // The local identity is unchanged. Use disposable network credentials
        // solely to allocate an LSA logon session. All test paths are local.
        if (!CreateProcessWithLogonW(L"WintetherClipboardFixture", L".", L"",
                                    LOGON_NETCREDENTIALS_ONLY, launcher.c_str(), command.data(),
                                    CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) {
            return fail("CreateProcessWithLogon");
        }
        return wait_for_child(process, 100000);
    }
    // Windows chooses a logon-specific name for a non-admin caller.
    // Refuse to reuse an existing station.
    const HWINSTA station = CreateWindowStationW(nullptr, CWF_CREATE_ONLY, WINSTA_ALL_ACCESS, nullptr);
    if (!station) return fail("CreateWindowStation");
    wchar_t stationName[256]{};
    DWORD bytesNeeded = 0;
    if (!GetUserObjectInformationW(station, UOI_NAME, stationName, sizeof(stationName), &bytesNeeded)) {
        return fail("GetUserObjectInformation");
    }
    const std::wstring name(stationName);
    if (name.empty() || _wcsicmp(name.c_str(), L"WinSta0") == 0) return 2;
    if (!SetProcessWindowStation(station)) return fail("SetProcessWindowStation");
    const HDESK desktop = CreateDesktopW(L"Verification", nullptr, nullptr, 0, GENERIC_ALL, nullptr);
    if (!desktop) return fail("CreateDesktop");
    if (!SetEnvironmentVariableW(L"WINTETHER_CLIPBOARD_FIXTURE_STATION", name.c_str())) return fail("SetEnvironmentVariable");

    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    std::wstring desktopPath = name + L"\\Verification";
    startup.lpDesktop = desktopPath.data();
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(nullptr, command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
                        nullptr, nullptr, &startup, &process)) {
        return fail("CreateProcess");
    }
    const int result = wait_for_child(process, 90000);
    CloseDesktop(desktop);
    return result;
}
