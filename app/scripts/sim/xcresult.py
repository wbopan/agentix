"""Read Xcode Cloud log and result bundles on Linux without xcresulttool."""
from datetime import datetime
from pathlib import Path
import re
import sys
from zipfile import ZipFile

import zstandard


def screenshots(archive, folder):
    # Xcode 27 stores PNG payloads separately from Zstandard attachment metadata.
    images, names = {}, {}
    for member in archive.namelist():
        if "/data." not in member:
            continue
        data = archive.read(member)
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            images[member.split("/data.")[-1]] = data
        elif data.startswith(b"\x28\xb5\x2f\xfd"):
            with zstandard.ZstdDecompressor().stream_reader(data) as reader:
                metadata = reader.read()
            for name, ref in re.findall(
                rb"K8:filename\[S6:StringK2:_vV\d+:([\w. -]+\.png)\].{0,420}?"
                rb"K10:payloadRef.{0,115}?V\d+:(0~[\w=-]+)", metadata, re.S
            ):
                names[ref.decode()] = name.decode()
    for key, data in images.items():
        with (folder / Path(names.get(key, key + ".png")).name).open("xb") as output:
            output.write(data)
    print(folder.name, len(images), "screenshots")
    return len(images)


def collect(out, count):
    missing = {"iPad", "iPhone", "build"}
    shots = {"iPhone": 0, "iPad": 0}
    seconds, crashes = 0, []
    for bundle in sorted(out.glob("*.zip")):
        with ZipFile(bundle) as archive:
            root = archive.namelist()[0].split("/")[0]
            if root.startswith("crash_log_bundle"):
                crashes.extend(Path(n).name for n in archive.namelist() if n.endswith(".ips"))
                continue
            device = next((name for name in shots if " on " + name in root), "build")
            folder = out / device
            folder.mkdir(exist_ok=True)
            if root.endswith(".xcresult"):
                shots[device] = screenshots(archive, folder)
                continue
            for member in archive.namelist():
                if not member.endswith(".log"):
                    continue
                log = archive.read(member)
                name = Path(member).name
                with (folder / name).open("xb") as output:
                    output.write(log)
                lines = log.decode(errors="replace")
                times = re.findall(r"^(\d{4}-\d\d-\d\dT[\d:.]+Z)", lines, re.M)
                if times:
                    duration = (datetime.fromisoformat(times[-1]) - datetime.fromisoformat(times[0])).total_seconds()
                    print(device, name, round(duration, 1), "s")
                    seconds += duration
                if "build-for-testing" in name and "** TEST BUILD SUCCEEDED **" in lines:
                    missing.discard("build")
                if name == "xcodebuild-test-without-building.log" and re.search(
                    rf"Executed {count} tests?, with 0 failures", lines
                ) and "** TEST EXECUTE SUCCEEDED **" in lines:
                    missing.discard(device)
                for line in lines.splitlines():
                    if " error: " in line or " failed (" in line:
                        print(line[:400])
    print("Sum of logged step durations (not billed time):", round(seconds, 1), "s")
    print(len(crashes), "crash reports")
    app_crashes = [n for n in crashes if n.startswith(("Agentix", "Swarm", "NotificationService"))]
    if missing or app_crashes or not all(shots.values()):
        sys.exit(f"Missing successful logs {sorted(missing)}, screenshots {shots}, app crashes {app_crashes}")


if __name__ == "__main__":
    collect(Path(sys.argv[1]), int(sys.argv[2]))
