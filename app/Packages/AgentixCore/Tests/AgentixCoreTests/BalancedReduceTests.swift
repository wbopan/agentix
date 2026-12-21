import Foundation
import Testing
@testable import AgentixCore

@Suite("Balanced reduction and preview bounds")
struct BalancedReduceTests {
    private indirect enum Node {
        case empty
        case leaf(Int)
        case branch(Node, Node)

        var depth: Int {
            switch self {
            case .empty, .leaf: return 0
            case .branch(let l, let r): return 1 + max(l.depth, r.depth)
            }
        }

        var values: [Int] {
            switch self {
            case .empty: return []
            case .leaf(let v): return [v]
            case .branch(let l, let r): return l.values + r.values
            }
        }
    }

    @Test("Preserves left-to-right order across empty, odd, and even inputs")
    func preservesOrder() {
        for count in [0, 1, 2, 3, 4, 5, 7, 16, 17, 150, 301] {
            let leaves = (0..<count).map(Node.leaf)
            let tree = BalancedReduce.combine(leaves, empty: .empty, Node.branch)
            #expect(tree.values == Array(0..<count))
        }
    }

    @Test("Keeps binary tree depth logarithmic instead of linear")
    func keepsLogarithmicDepth() {
        let count301 = (0..<301).map(Node.leaf)
        let tree301 = BalancedReduce.combine(count301, empty: .empty, Node.branch)
        #expect(tree301.depth == 9, "301 runs (150 mentions) must stay at depth 9, not 300")

        let count2000 = (0..<2000).map(Node.leaf)
        let tree2000 = BalancedReduce.combine(count2000, empty: .empty, Node.branch)
        #expect(tree2000.depth == 11, "2000 runs must stay at depth 11")
    }

    @Test("plainPreview matches plain on short strings and bounds large recycled seeds")
    func boundsPreviews() {
        #expect(plainPreview("**Hello** `@agent`") == plain("**Hello** `@agent`"))
        #expect(plainPreview("anything", maxChars: 0) == "")

        let dense = (0..<200).map { "Turn \($0): @coordinator @ui-builder @table-fixer checked." }.joined(separator: "\n")
        let preview = plainPreview(dense, maxChars: 240)
        #expect(!preview.isEmpty)
        #expect(preview.count <= 240)
        #expect(!preview.hasSuffix("@"), "must not cut cleanly into a bare mention marker")
        #expect(preview.hasPrefix("Turn 0: @coordinator"))

        let padded = String(repeating: " \n\r\t", count: 200) + "**Important**\rline two"
        #expect(plainPreview(padded) == "Important line two")
    }

    @Test("literalPreview preserves filenames, globs, and backticks verbatim while bounding length")
    func preservesToolLiterals() {
        #expect(literalPreview("Read __init__.py") == "Read __init__.py")
        #expect(literalPreview("Glob **/*.swift") == "Glob **/*.swift")
        #expect(literalPreview("Run `pytest -k __main__`\r\n  --maxfail=1") == "Run `pytest -k __main__` --maxfail=1")
        #expect(literalPreview("anything", maxChars: 0) == "")

        let padded = String(repeating: " \n\r", count: 200) + "Read src/__init__.py"
        #expect(literalPreview(padded) == "Read src/__init__.py")

        let longCmd = "grep " + (0..<200).map { "pkg_\($0)/__init__.py" }.joined(separator: " ")
        let bounded = literalPreview(longCmd, maxChars: 120)
        #expect(bounded.count <= 120)
        #expect(bounded.contains("__init__.py"))
    }
}
