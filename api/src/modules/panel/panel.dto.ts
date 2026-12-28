import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const MAX_NOTES = 10_000_000;

export class CreatePanelOfficeDto {
  @IsString()
  @Length(1, 200)
  name!: string;

  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class UpdatePanelOfficeDto {
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  /** No charge and no limit. */
  @IsOptional()
  @IsBoolean()
  exempt?: boolean;

  /** The total given by hand for this month, not an increment: sending it twice changes nothing. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_NOTES)
  extraNotes?: number;
}

export class PanelPlanDto {
  @IsString()
  @Length(1, 100)
  name!: string;

  @IsInt()
  @Min(1)
  @Max(MAX_NOTES)
  notes!: number;
}

export class PanelWorkspaceDto {
  @IsUUID()
  reference!: string;

  @IsInt()
  @Min(1)
  @Max(MAX_NOTES)
  notes!: number;
}

export class PanelWorkspacesDto {
  @IsArray()
  @ArrayMaxSize(20_000)
  @ArrayUnique((item: PanelWorkspaceDto) => item.reference)
  @ValidateNested({ each: true })
  @Type(() => PanelWorkspaceDto)
  workspaces!: PanelWorkspaceDto[];
}

export class PanelWorkspaceAccessDto {
  @IsString()
  @Length(1, 200)
  officeName!: string;

  @IsEmail()
  @MaxLength(254)
  email!: string;

  @IsString()
  @MaxLength(200)
  personName!: string;

  @IsInt()
  @Min(1)
  @Max(MAX_NOTES)
  notes!: number;
}
