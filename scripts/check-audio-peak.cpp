// Read the tray's Windows session peak without recording or retaining audio.
#include <windows.h>
#include <audiopolicy.h>
#include <endpointvolume.h>
#include <mmdeviceapi.h>
#include <wrl/client.h>

#include <chrono>
#include <cstdlib>
#include <iostream>
#include <thread>

using Microsoft::WRL::ComPtr;

int sample(DWORD expectedPid) {
    ComPtr<IMMDeviceEnumerator> devices;
    ComPtr<IMMDevice> speaker;
    ComPtr<IAudioSessionManager2> sessions;
    if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&devices))) ||
        FAILED(devices->GetDefaultAudioEndpoint(eRender, eMultimedia, &speaker)) ||
        FAILED(speaker->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr,
                                 reinterpret_cast<void**>(sessions.GetAddressOf())))) {
        std::cerr << "No default Windows render endpoint is available.\n";
        return 2;
    }

    std::cout << "READY" << std::endl;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(12);
    do {
        ComPtr<IAudioSessionEnumerator> list;
        int count = 0;
        if (SUCCEEDED(sessions->GetSessionEnumerator(&list)) && SUCCEEDED(list->GetCount(&count))) {
            for (int index = 0; index < count; ++index) {
                ComPtr<IAudioSessionControl> control;
                ComPtr<IAudioSessionControl2> owner;
                DWORD ownerPid = 0;
                if (FAILED(list->GetSession(index, &control)) || FAILED(control.As(&owner)) ||
                    owner->GetProcessId(&ownerPid) != S_OK || ownerPid != expectedPid) {
                    continue;
                }
                ComPtr<IAudioMeterInformation> meter;
                float peak = 0;
                if (SUCCEEDED(control.As(&meter)) && SUCCEEDED(meter->GetPeakValue(&peak)) && peak > 0.001f) {
                    std::cout << "PASS tray sample peak=" << peak << std::endl;
                    return 0;
                }
            }
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    } while (std::chrono::steady_clock::now() < deadline);

    std::cerr << "No nonzero audio peak for the expected tray process during the preview window.\n";
    return 1;
}

int main(int argc, char** argv) {
    if (argc != 2) {
        std::cerr << "Usage: check-audio-peak.exe <tray PID>\n";
        return 2;
    }
    char* end = nullptr;
    const DWORD pid = std::strtoul(argv[1], &end, 10);
    if (!end || *end || !pid || FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 2;
    const int result = sample(pid);
    CoUninitialize();
    return result;
}
