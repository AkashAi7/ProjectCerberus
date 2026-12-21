// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

contract EvidenceAnchor {
    struct Commitment {
        bytes32 root;
        bytes32 previousBatchHash;
        bytes32 batchHash;
        uint32 leafCount;
        uint64 blockNumber;
    }

    address public immutable publisher;
    uint64 public latestSequence;
    bytes32 public latestBatchHash;
    mapping(uint64 => Commitment) public commitments;
    mapping(bytes32 => bytes32) public audits;

    event AuditCommitted(bytes32 indexed capture, bytes32 digest);

    error Unauthorized();
    error InvalidCommitment();
    error InvalidSequence();
    error InvalidPreviousBatch();

    event BatchCommitted(
        uint64 indexed sequence,
        bytes32 root,
        bytes32 previousBatchHash,
        bytes32 batchHash,
        uint32 leafCount
    );

    constructor(address publisher_) {
        if (publisher_ == address(0)) revert InvalidCommitment();
        publisher = publisher_;
    }

    // Isolated captures each have their own sequence space, unlike recorder batches.
    function commitAudit(bytes32 capture, bytes32 digest) external {
        if (msg.sender != publisher) revert Unauthorized();
        if (capture == bytes32(0) || digest == bytes32(0) || audits[capture] != bytes32(0)) {
            revert InvalidCommitment();
        }
        audits[capture] = digest;
        emit AuditCommitted(capture, digest);
    }

    function commit(
        uint64 sequence,
        bytes32 root,
        bytes32 previousBatchHash,
        bytes32 batchHash,
        uint32 leafCount
    ) external {
        if (msg.sender != publisher) revert Unauthorized();
        if (sequence != latestSequence + 1) revert InvalidSequence();
        if (previousBatchHash != latestBatchHash) revert InvalidPreviousBatch();
        if (root == bytes32(0) || batchHash == bytes32(0) || leafCount == 0 || leafCount > 4096) {
            revert InvalidCommitment();
        }
        commitments[sequence] = Commitment(
            root, previousBatchHash, batchHash, leafCount, uint64(block.number)
        );
        latestSequence = sequence;
        latestBatchHash = batchHash;
        emit BatchCommitted(sequence, root, previousBatchHash, batchHash, leafCount);
    }
}
