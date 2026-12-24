import Foundation

public struct FileRef: Hashable, Codable, Sendable {
    public var path: String
    public var lineStart: Int?
    public var lineEnd: Int?
    /// The machine the file is on (the linking agent's, or named in a `machine:/path` link); nil lets swarmd look.
    public var machine: String? = nil
    /// When true, opens HTML/SVG/PDF as syntax-highlighted source instead of a WebTab page.
    public var forceSource: Bool = false

    public var name: String {
        let trimmed = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
        let base = (trimmed as NSString).lastPathComponent
        return base.isEmpty ? trimmed : base
    }

    public var ext: String { (name as NSString).pathExtension.lowercased() }

    /// HTML and SVG open as a web page (through `/__fs/open`) unless line anchors or `forceSource` ask for source.
    public var isPage: Bool {
        !forceSource && lines == nil && path.hasPrefix("/") && ["html", "htm", "svg"].contains(ext)
    }

    /// A PDF document previewed natively with PDFKit (text selection and region capture).
    public var isPDF: Bool {
        !forceSource && lines == nil && ext == "pdf"
    }

    /// A picture UIImage decodes, shown fitted to the pane.
    public var isImage: Bool {
        ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff", "avif"].contains(ext)
    }

    /// Audio or video played natively with AVKit.
    public var isMedia: Bool {
        ["mp4", "mov", "m4v", "webm", "mp3", "m4a", "wav", "aac", "flac"].contains(ext)
    }

    /// Office / iWork / rich documents previewed natively with QuickLook.
    public var isQuickLook: Bool {
        ["docx", "xlsx", "pptx", "doc", "xls", "ppt", "pages", "numbers", "key", "rtf", "epub", "usdz"].contains(ext)
    }

    /// Compressed archives inspected read-only via `/v1/archive`.
    public var isArchive: Bool {
        let low = name.lowercased()
        return low.hasSuffix(".zip") || low.hasSuffix(".tar") || low.hasSuffix(".tar.gz")
            || low.hasSuffix(".tgz") || low.hasSuffix(".tar.bz2") || low.hasSuffix(".tbz2")
            || low.hasSuffix(".tar.xz") || low.hasSuffix(".txz")
    }

    /// Best SF Symbol for the file capsule based on extension.
    public var symbolName: String {
        if path.hasSuffix("/") { return "folder" }
        if isImage { return "photo" }
        if isPDF { return "doc.richtext" }
        if isMedia { return ["mp3", "m4a", "wav", "aac", "flac"].contains(ext) ? "waveform" : "play.rectangle" }
        if isQuickLook { return "doc.richtext" }
        if isArchive { return "doc.zipper" }
        switch ext {
        case "md", "markdown", "mdx": return "doc.richtext"
        case "csv", "tsv": return "tablecells"
        case "json", "jsonc", "jsonl", "ndjson": return "curlybraces"
        case "diff", "patch": return "plus.forwardslash.minus"
        case "html", "htm", "svg": return "chevron.left.forwardslash.chevron.right"
        default: return "doc.text"
        }
    }

    /// The runner path serving the file's bytes as they are.
    public var rawPath: String {
        "/v1/fs" + (path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? path)
            + (machine.flatMap { $0.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) }.map { "?machine=\($0)" } ?? "")
    }

    /// `machine:/abs/path` (a link that names its machine, as the web layer passes it) split into machine and path.
    public static func split(_ raw: String) -> (machine: String?, path: String) {
        if let m = raw.wholeMatch(of: /([A-Za-z0-9][\w.-]*):(\/.*)/) { return (String(m.1), String(m.2)) }
        return (nil, raw)
    }

    /// The linked lines as a range, start and end in order; nil when the link names none.
    public var lines: ClosedRange<Int>? {
        guard let s = lineStart, s > 0 else { return nil }
        let e = max(s, lineEnd ?? s)
        return s...e
    }

    public var lineLabel: String? {
        guard let lines else { return nil }
        return lines.count == 1 ? "L\(lines.lowerBound)" : "L\(lines.lowerBound)-\(lines.upperBound)"
    }

    /// `path:14-18`, the form editors and agents understand.
    public var reference: String {
        guard let lines else { return path }
        return lines.count == 1 ? "\(path):\(lines.lowerBound)" : "\(path):\(lines.lowerBound)-\(lines.upperBound)"
    }

    public enum CodingKeys: String, CodingKey {
        case path, lineStart, lineEnd, machine, forceSource
    }

    public init(
        path: String,
        lineStart: Int? = nil,
        lineEnd: Int? = nil,
        machine: String? = nil,
        forceSource: Bool = false
    ) {
        self.path = path
        self.lineStart = lineStart
        self.lineEnd = lineEnd
        self.machine = machine
        self.forceSource = forceSource
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = try c.decode(String.self, forKey: .path)
        lineStart = try c.decodeIfPresent(Int.self, forKey: .lineStart)
        lineEnd = try c.decodeIfPresent(Int.self, forKey: .lineEnd)
        machine = try c.decodeIfPresent(String.self, forKey: .machine)
        forceSource = try c.decodeIfPresent(Bool.self, forKey: .forceSource) ?? false
    }
}

public struct FileEntry: Decodable, Sendable, Hashable {
    public let name: String
    public let path: String
    public let isDir: Bool
    public let size: Int
    public let modified: String?
    public let mime: String?

    public enum CodingKeys: String, CodingKey {
        case name, path, size, modified, mime
        case isDir = "is_dir"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        path = try c.decode(String.self, forKey: .path)
        isDir = try c.decodeIfPresent(Bool.self, forKey: .isDir) ?? false
        size = try c.decodeIfPresent(Int.self, forKey: .size) ?? 0
        modified = try c.decodeIfPresent(String.self, forKey: .modified)
        mime = try c.decodeIfPresent(String.self, forKey: .mime)
    }

    public func toDict() -> [String: Any] {
        var d: [String: Any] = ["name": name, "path": path, "is_dir": isDir, "size": size]
        if let modified { d["modified"] = modified }
        if let mime { d["mime"] = mime }
        return d
    }
}

public struct LocalFile: Decodable, Sendable {
    public let path: String
    public let name: String
    public let size: Int
    public let truncated: Bool
    public let text: String
    public var binary: Bool? = nil
    public var isDir: Bool? = nil
    public var archive: Bool? = nil
    public var entries: [FileEntry]? = nil
    public var entriesTruncated: Bool? = nil
    public var offset: Int? = nil
    public var nextOffset: Int? = nil
    public var hasPrev: Bool? = nil
    public var hasMore: Bool? = nil
    public var lineStart: Int? = nil
    public var source: String? = nil
    public var modified: String? = nil
    public var mime: String? = nil

    public enum CodingKeys: String, CodingKey {
        case path, name, size, truncated, text, binary, archive, entries, offset, source, modified, mime
        case isDir = "is_dir"
        case entriesTruncated = "entries_truncated"
        case nextOffset = "next_offset"
        case hasPrev = "has_prev"
        case hasMore = "has_more"
        case lineStart = "line_start"
    }

    public init(
        path: String,
        name: String,
        size: Int,
        truncated: Bool,
        text: String,
        binary: Bool? = nil,
        isDir: Bool? = nil,
        archive: Bool? = nil,
        entries: [FileEntry]? = nil,
        entriesTruncated: Bool? = nil,
        offset: Int? = nil,
        nextOffset: Int? = nil,
        hasPrev: Bool? = nil,
        hasMore: Bool? = nil,
        lineStart: Int? = nil,
        source: String? = nil,
        modified: String? = nil,
        mime: String? = nil
    ) {
        self.path = path
        self.name = name
        self.size = size
        self.truncated = truncated
        self.text = text
        self.binary = binary
        self.isDir = isDir
        self.archive = archive
        self.entries = entries
        self.entriesTruncated = entriesTruncated
        self.offset = offset
        self.nextOffset = nextOffset
        self.hasPrev = hasPrev
        self.hasMore = hasMore
        self.lineStart = lineStart
        self.source = source
        self.modified = modified
        self.mime = mime
    }
}

public struct ArchiveResponse: Decodable, Sendable {
    public let path: String
    public let name: String
    public let size: Int
    public var archive: Bool? = nil
    public var archivePath: String? = nil
    public var member: String? = nil
    public var mime: String? = nil
    public var binary: Bool? = nil
    public var truncated: Bool? = nil
    public var text: String? = nil
    public var entries: [FileEntry]? = nil
    public var entriesTruncated: Bool? = nil

    public enum CodingKeys: String, CodingKey {
        case path, name, size, archive, member, mime, binary, truncated, text, entries
        case archivePath = "archive_path"
        case entriesTruncated = "entries_truncated"
    }

    public init(
        path: String,
        name: String,
        size: Int,
        archive: Bool? = nil,
        archivePath: String? = nil,
        member: String? = nil,
        mime: String? = nil,
        binary: Bool? = nil,
        truncated: Bool? = nil,
        text: String? = nil,
        entries: [FileEntry]? = nil,
        entriesTruncated: Bool? = nil
    ) {
        self.path = path
        self.name = name
        self.size = size
        self.archive = archive
        self.archivePath = archivePath
        self.member = member
        self.mime = mime
        self.binary = binary
        self.truncated = truncated
        self.text = text
        self.entries = entries
        self.entriesTruncated = entriesTruncated
    }
}
