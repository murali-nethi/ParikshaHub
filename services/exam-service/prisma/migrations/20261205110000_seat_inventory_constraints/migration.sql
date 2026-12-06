ALTER TABLE "CentreShift"
  ADD CONSTRAINT "CentreShift_totalSeats_200_to_1200"
    CHECK ("totalSeats" BETWEEN 200 AND 1200),
  ADD CONSTRAINT "CentreShift_groundFloor_range"
    CHECK ("groundFloorSeats" BETWEEN 0 AND "totalSeats"),
  ADD CONSTRAINT "CentreShift_scribe_range"
    CHECK ("scribeSeats" BETWEEN 0 AND "totalSeats"),
  ADD CONSTRAINT "CentreShift_shared_accessible_range"
    CHECK ("sharedAccessibleSeats" BETWEEN 0 AND LEAST("groundFloorSeats", "scribeSeats"));

ALTER TABLE "ApplicantPreference"
  ADD CONSTRAINT "ApplicantPreference_rank_1_to_3"
    CHECK ("rank" BETWEEN 1 AND 3);

ALTER TABLE "SeatAssignment"
  ADD CONSTRAINT "SeatAssignment_seatNumber_positive"
    CHECK ("seatNumber" BETWEEN 1 AND 1200),
  ADD CONSTRAINT "SeatAssignment_preferenceRank_1_to_3"
    CHECK ("preferenceRank" BETWEEN 1 AND 3);

ALTER TABLE "AllocationRun"
  ADD CONSTRAINT "AllocationRun_counts_consistent"
    CHECK ("eligibleCount" >= 0 AND "assignedCount" >= 0 AND "unassignedCount" >= 0 AND "assignedCount" + "unassignedCount" = "eligibleCount");
