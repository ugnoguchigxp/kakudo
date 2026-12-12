"""Inputs for a reproducible comparison on a reserved evaluation set."""

from typing import Annotated, Literal

from pydantic import AwareDatetime, Field, model_validator

from kakudo.mcp.contracts import SHORT_TEXT, Contract


class TimeSplit(Contract):
    kind: Literal["time"]
    time_column: SHORT_TEXT
    label_time_column: SHORT_TEXT
    selection_from: AwareDatetime
    test_from: AwareDatetime
    test_until: AwareDatetime

    @model_validator(mode="after")
    def ordered_cutoffs(self):
        if not self.selection_from < self.test_from < self.test_until:
            raise ValueError("selection_from, test_from, and test_until must be in chronological order")
        if self.time_column == self.label_time_column:
            raise ValueError("decision time and outcome time need distinct columns")
        return self


class GroupSplit(Contract):
    kind: Literal["group"]
    group_column: SHORT_TEXT
    selection_groups: Annotated[list[SHORT_TEXT], Field(min_length=1)]
    test_groups: Annotated[list[SHORT_TEXT], Field(min_length=1)]

    @model_validator(mode="after")
    def distinct_groups(self):
        groups = self.selection_groups + self.test_groups
        if len(set(groups)) != len(groups):
            raise ValueError("selection and test groups must be distinct")
        return self


class ClassificationEvaluation(Contract):
    kind: Literal["classification"]
    positive_label: SHORT_TEXT
    batch_column: SHORT_TEXT
    limit_per_batch: Annotated[int, Field(gt=0)]
    baseline_column: SHORT_TEXT
    baseline_order: Literal["ascending", "descending"]
    minimum_additional_hits: Annotated[int, Field(gt=0)]


class RegressionEvaluation(Contract):
    kind: Literal["regression"]
    unit: SHORT_TEXT
    baseline_column: SHORT_TEXT | None = None
    baseline: Literal["training_median"] | None = None
    minimum_mae_improvement: Annotated[float, Field(gt=0)]

    @model_validator(mode="after")
    def one_baseline(self):
        if (self.baseline_column is None) == (self.baseline is None):
            raise ValueError("choose either a baseline column or training_median")
        return self


class PredictionSettings(Contract):
    row_id_column: SHORT_TEXT
    label_column: SHORT_TEXT
    features: Annotated[dict[SHORT_TEXT, Literal["numeric", "categorical"]], Field(min_length=1)]
    split: Annotated[TimeSplit | GroupSplit, Field(discriminator="kind")]
    evaluation: Annotated[ClassificationEvaluation | RegressionEvaluation, Field(discriminator="kind")]

    @model_validator(mode="after")
    def inputs_available_at_decision_time(self):
        outcomes = {self.label_column}
        before_decision = {self.row_id_column, self.evaluation.baseline_column}
        if isinstance(self.split, TimeSplit):
            outcomes.add(self.split.label_time_column)
            before_decision.add(self.split.time_column)
            if self.label_column == self.split.label_time_column:
                raise ValueError("the outcome and its recording time need distinct columns")
        else:
            before_decision.add(self.split.group_column)
        if isinstance(self.evaluation, ClassificationEvaluation):
            before_decision.add(self.evaluation.batch_column)
        if outcomes.intersection(before_decision | self.features.keys()):
            raise ValueError("outcome columns cannot be used to identify, split, rank, or predict rows")
        if self.row_id_column in self.features:
            raise ValueError("the row identifier cannot be a feature")
        return self

    def required_columns(self, *, include_baseline: bool = True) -> set[str]:
        columns = {*self.features, self.row_id_column, self.label_column}
        if isinstance(self.split, TimeSplit):
            columns.update((self.split.time_column, self.split.label_time_column))
        else:
            columns.add(self.split.group_column)
        if isinstance(self.evaluation, ClassificationEvaluation):
            columns.add(self.evaluation.batch_column)
        if include_baseline and self.evaluation.baseline_column is not None:
            columns.add(self.evaluation.baseline_column)
        return columns
